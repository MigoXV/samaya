export type QuestionReply = {
  question: string;
  answer: string;
  questionItemId?: string;
};
export type AsyncQuestionReply = { questionItemId: string; answer: string };
export type UserMessagePart =
  | { type: "text"; text: string }
  | { type: "replies"; replies: QuestionReply[] };

// Decode only complete, valid reply envelopes; keep malformed data and code examples verbatim.
export function userMessageParts(text: string): UserMessagePart[] {
  const parts: UserMessagePart[] = [];
  const pattern =
    /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>[ \t]*(?=\r?$|\n)/gm;
  const fences = /^ {0,3}(`{3,}|~{3,})[^\n]*$/gm;
  let fence: string | null = null;
  let fenceMatch = fences.exec(text);
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    while (fenceMatch && fenceMatch.index < match.index) {
      const marker = fenceMatch[1];
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
      fenceMatch = fences.exec(text);
    }
    if (fence) continue;
    let replies: unknown;
    try {
      replies = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (
      !Array.isArray(replies) ||
      !replies.length ||
      !replies.every(
        (reply) =>
          reply &&
          typeof reply === "object" &&
          typeof reply.question === "string" &&
          typeof reply.answer === "string" &&
          (reply.questionItemId === undefined ||
            typeof reply.questionItemId === "string"),
      )
    )
      continue;
    if (match.index > cursor)
      parts.push({ type: "text", text: text.slice(cursor, match.index) });
    parts.push({ type: "replies", replies });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length)
    parts.push({ type: "text", text: text.slice(cursor) });
  return parts.filter((part) => part.type !== "text" || part.text.trim());
}

export type NativeQuestion = { title: string; options?: string[] };
export function questionIdentity(item: string, index: number) {
  return JSON.stringify(["request_user_input_async", item, index]);
}

// Only replace whole native question blocks, in source order. Never interpret
// ordinary Markdown lists as questions or discard surrounding commentary.
export function questionParts(text: string, questions: NativeQuestion[]) {
  const parts: (string | number)[] = [];
  const raw = text.replace(/\r\n/g, "\n");
  let cursor = 0;
  for (const [index, question] of questions.entries()) {
    if (typeof question?.title !== "string" || !question.title.trim()) continue;
    const options = Array.isArray(question.options) ? question.options : [];
    const block = [question.title, ...options.map((o) => `- ${o}`)].join("\n");
    const start = ("\n" + raw + "\n").indexOf("\n" + block + "\n", cursor);
    if (start < 0) return null;
    if (start > cursor) parts.push(raw.slice(cursor, start));
    parts.push(index);
    cursor = start + block.length;
  }
  if (cursor < raw.length) parts.push(raw.slice(cursor));
  return parts;
}
