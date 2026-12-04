import { createAgent, registerTools } from "@ui-sdk/solid/agent";

type AgentConfirmHandler = (message: string) => boolean | Promise<boolean>;

let confirmHandler: AgentConfirmHandler | null = null;

function setAgentConfirmHandler(handler: AgentConfirmHandler | null): void {
  confirmHandler = handler;
}

const agent = createAgent({
  allow: (step) => {
    if (!step.confirm) return true;
    if (confirmHandler) return confirmHandler(step.confirm);
    return false;
  },
});

if (typeof document !== "undefined") {
  registerTools(agent, { allow: () => true });
}

if (typeof window !== "undefined") {
  Object.assign(window, {
    agent,
    __setAgentConfirmHandler: setAgentConfirmHandler,
  });
}
