import { createContext } from "react";
import type { AsyncQuestion, useAsyncQuestions } from "./useAsyncQuestions";

export type AnswerDraft = { choice: string | null; custom: string };

type QuestionContext = ReturnType<typeof useAsyncQuestions> & {
  drafts: Map<string, AnswerDraft>;
  originals: ReadonlySet<string>;
  register: (ids: string[]) => () => void;
  target?: AsyncQuestion;
  locate: (id?: string) => void;
  stop: (failed?: boolean) => void;
  missing: boolean;
};

export const AsyncQuestionContext = createContext<QuestionContext | null>(null);
export const questionAnchor = (id: string) =>
  `question-${encodeURIComponent(id)}`;
