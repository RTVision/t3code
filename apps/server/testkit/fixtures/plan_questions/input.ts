import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";

import { PLAN_QUESTIONS_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function planQuestionsInput(answers: ProviderUserInputAnswers): OrchestratorFixtureInput {
  return {
    interactionMode: "plan",
    steps: [
      { type: "message", text: PLAN_QUESTIONS_PROMPT },
      {
        type: "answer_next_user_input_request",
        answers,
      },
    ],
  };
}
