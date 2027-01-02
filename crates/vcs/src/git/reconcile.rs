//! Bring the shared index up to date with a selective commit.
//!
//! The commit is built in a private index, so the shared one still holds what
//! was staged before it. Each path the commit changed is merged three ways:
//! the parent's entry is the base, the staged and the committed entry are the
//! two sides. Replaying the commit's patch instead cannot tell whether its
//! lines are staged already and adds them twice (issue #24529).

use std::{
	borrow::Cow,
	collections::{BTreeMap, BTreeSet},
};

use gix::{
	bstr::ByteSlice,
	diff::blob::{Algorithm, Diff, InternedInput},
	index::entry::Mode,
	merge::blob::{
		Resolution,
		builtin_driver::text::{Conflict, Labels, Options},
	},
};

use super::{
	GitRepo,
	mutate::{commit_tree, reject_unmerged_index},
	open::{load_index_or_head, lock_index},
	patch::{
		FileEntry, blob_bytes, file_directory_conflict, index_state_map, prepare_index_map, tree_map,
	},
};
use crate::error::{Error, Result};

/// Most work (lines times changed lines) spent on one minimal line diff, about
/// 0.1 s. The index lock is held meanwhile, and the worst case is quadratic.
const MAX_DIFF_WORK: usize = 1 << 24;

/// Outcome for one path: its new index entry (`None` when absent), or `Err`
/// when the staged changes overlap the commit's.
type Merged = std::result::Result<Option<FileEntry>, Overlap>;

struct Overlap;

impl GitRepo {
	/// Prepare the shared index before publishing a selective commit of `tree`
	/// on `parent_commit`. `selected_tree` is the tree before a pre-commit hook
	/// edited it. The caller holds the returned lock across the HEAD
	/// compare-and-swap. Paths whose staged changes overlap the commit's keep
	/// them and are named in the returned notes.
	pub(super) fn prepare_commit_index(
		repo: &gix::Repository,
		parent_commit: Option<gix::ObjectId>,
		selected_tree: gix::ObjectId,
		tree: gix::ObjectId,
	) -> Result<(gix::lock::File, Vec<String>)> {
		let lock = lock_index(repo, None).map_err(|err| {
			Error::backend("git commit: could not lock the shared index; commit not published", err)
		})?;
		let index = load_index_or_head(repo, "git commit read shared index")?;
		reject_unmerged_index(&index, "git commit")?;
		let mut state = index_state_map(&index);

		let parent = match parent_commit {
			Some(commit) => read_tree(repo, commit_tree(repo, &commit)?)?,
			None => repo.empty_tree(),
		};
		let selected = read_tree(repo, selected_tree)?;
		let committed = read_tree(repo, tree)?;
		let changes = changed_paths(repo, &parent, &committed)?;

		// Every path of the parent, read once and only for a possible staged
		// move.
		let mut parent_paths = None;
		let mut kept = BTreeSet::new();
		let mut updates = Vec::new();
		for (path, change) in &changes {
			let staged = state.get(path).filter(|entry| !entry.intent_to_add);
			let moved = match staged {
				Some(staged)
					if change.base.is_none()
						&& is_staged_move(
							repo,
							staged,
							path,
							&state,
							&parent,
							&mut parent_paths,
							&changes,
						)? =>
				{
					Some(staged)
				},
				_ => None,
			};
			let versions = Versions {
				// A staged move left the source's content at the new path, so
				// that content is what the commit's version is based on (issue
				// #20298).
				base: moved.or(change.base.as_ref()),
				staged,
				committed: change.committed.as_ref(),
			};
			let selected = tree_entry(&selected, path)?;
			match merge_path(repo, versions, selected.as_ref())? {
				Ok(entry) if entry.as_ref() != staged => updates.push((path, entry)),
				Ok(_) => {},
				Err(Overlap) => {
					kept.insert(path.as_str());
				},
			}
		}
		// Removals first: a deleted directory may make way for a file.
		for (path, _) in updates.iter().filter(|(_, entry)| entry.is_none()) {
			state.remove(path.as_str());
		}
		for (path, entry) in updates {
			let Some(entry) = entry else { continue };
			if file_directory_conflict(&state, path).is_some() {
				kept.insert(path.as_str());
			} else {
				state.insert(path.clone(), entry);
			}
		}

		let notes = kept
			.into_iter()
			.map(|path| {
				format!(
					"{path}: its shared-index entry holds someone else's staged changes and was left \
					 as is; inspect `git diff --cached` before committing it."
				)
			})
			.collect();
		Ok((prepare_index_map(repo, &state, None, Some(&index), lock)?, notes))
	}
}

/// One path the commit changed, in its parent and in the commit.
struct Change {
	base:      Option<FileEntry>,
	committed: Option<FileEntry>,
}

#[derive(Clone, Copy)]
struct Versions<'a> {
	base:      Option<&'a FileEntry>,
	staged:    Option<&'a FileEntry>,
	committed: Option<&'a FileEntry>,
}

fn read_tree(repo: &gix::Repository, id: gix::ObjectId) -> Result<gix::Tree<'_>> {
	repo
		.find_tree(id)
		.map_err(|err| Error::backend("git commit read tree", err))
}

fn tree_entry(tree: &gix::Tree<'_>, path: &str) -> Result<Option<FileEntry>> {
	Ok(tree
		.lookup_entry_by_path(path)
		.map_err(|err| Error::backend("git commit read tree", err))?
		.filter(|entry| !entry.mode().is_tree())
		.map(|entry| FileEntry::new(entry.object_id(), entry.mode().into())))
}

fn changed_paths(
	repo: &gix::Repository,
	parent: &gix::Tree<'_>,
	committed: &gix::Tree<'_>,
) -> Result<BTreeMap<String, Change>> {
	let changes = repo
		.diff_tree_to_tree(parent, committed, gix::diff::Options::default())
		.map_err(|err| Error::backend("git commit diff trees", err))?;
	let mut paths = BTreeMap::new();
	for change in changes {
		let path = change.location().to_str_lossy().into_owned();
		let base = tree_entry(parent, &path)?;
		let committed = tree_entry(committed, &path)?;
		if base != committed {
			paths.insert(path, Change { base, committed });
		}
	}
	Ok(paths)
}

/// Whether `staged` at the new `path` is an unedited `git mv` that the commit
/// also makes: exactly one parent file with this content is gone from the
/// index, the commit deletes it, and neither the index nor the commit has the
/// content at another new path.
fn is_staged_move(
	repo: &gix::Repository,
	staged: &FileEntry,
	path: &str,
	index: &BTreeMap<String, FileEntry>,
	parent: &gix::Tree<'_>,
	parent_paths: &mut Option<BTreeMap<String, FileEntry>>,
	changes: &BTreeMap<String, Change>,
) -> Result<bool> {
	let moved_by_commit = changes.iter().any(|(source, change)| {
		change.committed.is_none()
			&& change.base.as_ref() == Some(staged)
			&& !index.contains_key(source)
	});
	let committed_elsewhere = changes.iter().any(|(other, change)| {
		other != path && change.base.is_none() && change.committed.as_ref() == Some(staged)
	});
	if !moved_by_commit || committed_elsewhere {
		return Ok(false);
	}
	let parent = match parent_paths {
		Some(paths) => paths,
		None => parent_paths.insert(tree_map(repo, parent.id)?),
	};
	let sources = parent
		.iter()
		.filter(|(source, entry)| *entry == staged && !index.contains_key(*source))
		.count();
	let staged_elsewhere = index
		.iter()
		.any(|(other, entry)| other != path && entry == staged && !parent.contains_key(other));
	Ok(sources == 1 && !staged_elsewhere)
}

/// Merge the commit's change to one path into its staged version. `selected` is
/// the committed version before a pre-commit hook edited it.
fn merge_path(
	repo: &gix::Repository,
	versions: Versions<'_>,
	selected: Option<&FileEntry>,
) -> Result<Merged> {
	if selected == versions.committed {
		return merge_entry(repo, versions, SamePlace::KeepBoth);
	}
	// Compare with the final version first: the staged one may hold the hook's
	// edits already. Lines the hook rewrote look like someone else's here.
	if let Ok(merged) = merge_entry(repo, versions, SamePlace::Overlap)? {
		return Ok(Ok(merged));
	}
	// The staged version may instead hold lines the hook went on to rewrite, so
	// follow the commit through its own steps.
	let before_hook = Versions { committed: selected, ..versions };
	let Ok(staged) = merge_entry(repo, before_hook, SamePlace::KeepBoth)? else {
		return Ok(Err(Overlap));
	};
	let hook = Versions { base: selected, staged: staged.as_ref(), ..versions };
	merge_entry(repo, hook, SamePlace::Overlap)
}

/// What to do when both sides only add lines, at the same place, and have none
/// of them in common.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SamePlace {
	/// Keep both, the committed lines first.
	KeepBoth,
	Overlap,
}

fn merge_entry(
	repo: &gix::Repository,
	versions: Versions<'_>,
	same_place: SamePlace,
) -> Result<Merged> {
	let Versions { base, staged, committed } = versions;
	if staged == committed || base == committed {
		return Ok(Ok(staged.cloned()));
	}
	if staged == base {
		return Ok(Ok(committed.cloned()));
	}
	let (Some(ours), Some(theirs)) = (staged, committed) else {
		return Ok(Err(Overlap));
	};
	let Some(mode) = merge_mode(base, ours, theirs) else {
		return Ok(Err(Overlap));
	};
	let id = if ours.id == theirs.id || base.is_some_and(|base| base.id == theirs.id) {
		ours.id
	} else if base.is_some_and(|base| base.id == ours.id) {
		theirs.id
	} else if mode == Mode::FILE || mode == Mode::FILE_EXECUTABLE {
		let base = base.map(|base| blob_bytes(repo, base.id)).transpose()?;
		let (ours, theirs) = (blob_bytes(repo, ours.id)?, blob_bytes(repo, theirs.id)?);
		let Some(text) = merge_text(base.as_deref(), &ours, &theirs, same_place) else {
			return Ok(Err(Overlap));
		};
		repo
			.write_blob(&text)
			.map_err(|err| Error::backend("git commit write blob", err))?
			.detach()
	} else {
		return Ok(Err(Overlap));
	};
	Ok(Ok(Some(FileEntry::new(id, mode))))
}

/// Merge two changed texts, `None` when they overlap. Merge drivers are not
/// consulted: `merge=union` would stage shared lines twice.
fn merge_text<'a>(
	base: Option<&[u8]>,
	ours: &'a [u8],
	theirs: &'a [u8],
	same_place: SamePlace,
) -> Option<Cow<'a, [u8]>> {
	let old = base.unwrap_or_default();
	if [old, ours, theirs].iter().any(|text| text.contains(&0)) {
		return None;
	}
	let mut conflict = Conflict::default();
	if let (Some(to_ours), Some(to_theirs), Some(between)) =
		(LineChanges::new(old, ours), LineChanges::new(old, theirs), LineChanges::new(ours, theirs))
	{
		// One version lies between two others, sharing every change with them,
		// exactly when its distances to them add up to the distance between them.
		if to_ours.total() + between.total() == to_theirs.total() {
			// Part of the commit was staged: none of it is anyone else's.
			return Some(theirs.into());
		}
		if to_theirs.total() + between.total() == to_ours.total() {
			// The whole commit was staged, along with other changes.
			return Some(ours.into());
		}
		if same_place == SamePlace::KeepBoth
			&& to_ours.removed + to_theirs.removed == 0
			&& to_ours.total() + to_theirs.total() == between.total()
		{
			conflict = Conflict::ResolveWithUnion;
		}
	}
	let mut merged = Vec::with_capacity(ours.len().max(theirs.len()));
	let resolution = gix::merge::blob::builtin_driver::text(
		&mut merged,
		&mut InternedInput::default(),
		Labels::default(),
		theirs,
		base?,
		ours,
		Options { conflict, ..Options::default() },
	);
	(resolution != Resolution::Conflict).then_some(merged.into())
}

/// The mode after both sides' changes, `None` when they set different ones.
fn merge_mode(base: Option<&FileEntry>, ours: &FileEntry, theirs: &FileEntry) -> Option<Mode> {
	if ours.mode == theirs.mode {
		return Some(ours.mode);
	}
	let base = base?.mode;
	if ours.mode == base {
		Some(theirs.mode)
	} else {
		(theirs.mode == base).then_some(ours.mode)
	}
}

/// Lines added and removed by the shortest edit from one text to another.
struct LineChanges {
	added:   usize,
	removed: usize,
}

impl LineChanges {
	/// `None` when finding the shortest edit could take too long.
	fn new(old: &[u8], new: &[u8]) -> Option<Self> {
		let input = InternedInput::new(old, new);
		let count = |algorithm| {
			let diff = Diff::compute(algorithm, &input);
			Self { added: diff.count_additions() as usize, removed: diff.count_removals() as usize }
		};
		// The quick diff is never shorter, so it bounds the minimal one's work.
		let quick = count(Algorithm::Histogram).total();
		let work = (input.before.len() + input.after.len()).saturating_mul(quick);
		(work <= MAX_DIFF_WORK).then(|| count(Algorithm::MyersMinimal))
	}

	const fn total(&self) -> usize {
		self.added + self.removed
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn staged_changes_merge_with_the_commit() {
		let temp = tempfile::tempdir().expect("tempdir");
		let repo = gix::init(temp.path()).expect("init");
		let entry = |text: &str| {
			let id = repo.write_blob(text).expect("write blob").detach();
			FileEntry::new(id, Mode::FILE)
		};
		// (case, parent, staged, committed before hooks, committed, expected
		// index; `None` = overlap)
		type Row = (
			&'static str,
			Option<&'static str>,
			Option<&'static str>,
			&'static str,
			&'static str,
			Option<&'static str>,
		);
		let rows: &[Row] = &[
			("nothing staged", Some("1\n"), Some("1\n"), "1\n2\n", "1\n2\n", Some("1\n2\n")),
			("all staged", Some("1\n"), Some("1\n2\n"), "1\n2\n", "1\n2\n", Some("1\n2\n")),
			("part staged", Some("1\n"), Some("1\n2\n"), "1\n2\n3\n", "1\n2\n3\n", Some("1\n2\n3\n")),
			(
				"all and more staged",
				Some("1\n"),
				Some("1\n2\nu\n"),
				"1\n2\n",
				"1\n2\n",
				Some("1\n2\nu\n"),
			),
			(
				"other line staged",
				Some("1\na\nb\nc\n"),
				Some("U\na\nb\nc\n"),
				"1\na\nb\nC\n",
				"1\na\nb\nC\n",
				Some("U\na\nb\nC\n"),
			),
			("same line staged", Some("1\n"), Some("u\n"), "x\n", "x\n", None),
			(
				"other append staged",
				Some("1\n"),
				Some("1\nu\n"),
				"1\n2\n",
				"1\n2\n",
				Some("1\n2\nu\n"),
			),
			(
				"part and other append staged",
				Some("1\n"),
				Some("1\nu\n2\n"),
				"1\n2\n3\n",
				"1\n2\n3\n",
				None,
			),
			("new file part staged", None, Some("1\n"), "1\n2\n", "1\n2\n", Some("1\n2\n")),
			("other new file staged", None, Some("u\n"), "1\n", "1\n", None),
			("deletion staged", Some("1\n"), None, "1\n2\n", "1\n2\n", None),
			("binary staged", Some("1\0\n"), Some("1\0\nu\n"), "1\0\n2\n", "1\0\n2\n", None),
			("unformatted staged", Some("1\n"), Some("1\na\n"), "1\na\n", "1\nA\n", Some("1\nA\n")),
			(
				"part unformatted staged",
				Some("1\n"),
				Some("1\na\n"),
				"1\na\nb\n",
				"1\nA\nB\n",
				Some("1\nA\nB\n"),
			),
			("formatted staged", Some("1\n"), Some("1\nA\n"), "1\na\n", "1\nA\n", Some("1\nA\n")),
			(
				"formatted and more staged",
				Some("1\n"),
				Some("1\nA\nu\n"),
				"1\na\n",
				"1\nA\n",
				Some("1\nA\nu\n"),
			),
		];
		for &(case, base, staged, selected, committed, expected) in rows {
			let (base, staged) = (base.map(entry), staged.map(entry));
			let (selected, committed) = (entry(selected), entry(committed));
			let versions = Versions {
				base:      base.as_ref(),
				staged:    staged.as_ref(),
				committed: Some(&committed),
			};
			let merged = merge_path(&repo, versions, Some(&selected)).expect(case);
			let merged = merged.ok().map(|entry| {
				let bytes = blob_bytes(&repo, entry.expect("file kept").id).expect("read merged");
				String::from_utf8(bytes).expect("utf-8")
			});
			assert_eq!(merged.as_deref(), expected, "{case}");
		}
	}
}
