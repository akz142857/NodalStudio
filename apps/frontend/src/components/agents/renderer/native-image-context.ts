import { createContext } from "react";
import type { readAgentPreviewImage } from "../../../platform/agent-cli-driver";

export const NativeConversationImageScope = createContext<Parameters<typeof readAgentPreviewImage>[2]>(undefined);
