// agy can end a failed turn with end_turn and put the error in assistant text.
// After prose, require both newline boundaries to avoid matching quoted warnings.
const trailingWarning = /\r?\n⚠\ufe0f?[ \t]+([^\r\n]+)\r?\n$/;
const standaloneWarning = /^(?:\r?\n)?⚠\ufe0f?[ \t]*([^\r\n]+)(?:\r?\n)?$/;
const statusError = /^[A-Z][A-Z0-9_]+ \(code \d{3}\): [^\r\n]+$/;
const executorError = /^(?:agent executor error|failed to construct executor): [^\r\n]+$/;
// agy words these refusals itself, without a status code; detail may follow on the same line.
const refusalSentences = [
  "You have exhausted your quota on this model.",
  "Your AI credits balance is too low to continue.",
  "Your organization is out of prepaid AI credits.",
  "Your organization's prepaid balance is insufficient.",
  "Our servers are experiencing high traffic right now,",
];

function isErrorNotice(warning: string): boolean {
  return (
    statusError.test(warning) || refusalSentences.some((sentence) => warning.startsWith(sentence))
  );
}

export function parseTurnError(text: string): string | null {
  const trailing = trailingWarning.exec(text)?.[1];
  if (trailing && (isErrorNotice(trailing) || executorError.test(trailing))) return trailing;

  const standalone = standaloneWarning.exec(text)?.[1];
  if (standalone && isErrorNotice(standalone)) return standalone;

  // Older executor errors can omit the icon or separate it with arbitrary whitespace.
  const legacy = text.replace(/^⚠\ufe0f?\s*/, "").replace(/\r?\n$/, "");
  return executorError.test(legacy) ? legacy : null;
}
