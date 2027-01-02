import { DEEPSEEK_PROMPT_MARKUP } from "./deepseek";
import type { MarkupOpener } from "./markup";

/**
 * What the chat templates of open-weight models delimit turns and tool results
 * with. One list for every family: a host may serve a finetune, or a model the
 * catalog does not know, under any of these templates.
 */
export const PROMPT_MARKUP: readonly MarkupOpener[] = [
	...DEEPSEEK_PROMPT_MARKUP,
	// `<|im_end|>`, `<|user|>`, `<|eot_id|>`, `<|start|>`: ChatML (Qwen, MiMo, Step, Nemotron), GLM, Kimi, Llama, Harmony.
	{ head: "<", tail: "\\|[A-Za-z][A-Za-z0-9_]{0,63}\\|>" },
	// Gemma 4: `<|turn>`, `<turn|>`, `<|tool_response>`, `<tool_response|>`, and its string quote `<|"|>`.
	{ head: "<", tail: '(?:\\|[a-z_]{1,32}>|[a-z_]{1,32}\\|>|\\|"\\|>)' },
	// Gemma 3, and the sequence tokens of several tokenizers.
	{ head: "<", tail: "(?:start_of_turn|end_of_turn|bos|eos|sop|eop|\\/?s)>" },
	// Plain tags around a tool result or call: Qwen, GLM, Hermes, MiMo, Step, Nemotron; `<response>` is MiniMax's.
	{ head: "<", tail: "\\/?(?:tool_response|response|(?:minimax:)?tool_call)>" },
	// Mistral, GLM's prefix and Kimi's sequence tokens.
	{
		head: "\\[",
		tail: "(?:\\/?(?:INST|SYSTEM_PROMPT|AVAILABLE_TOOLS|TOOL_RESULTS|TOOL_CONTENT|THINK)|TOOL_CALLS|ARGS|CALL_ID|[gs]MASK|BOS|EOS|EOT)\\]",
	},
	// MiniMax: `]~b]user`, `[e~[`, `]~!b[`, `]!p~[`, `]!d~[`.
	{ head: "\\]", tail: "(?:~b\\]|~!b\\[|![pd]~\\[)" },
	{ head: "\\[", tail: "e~\\[" },
];
