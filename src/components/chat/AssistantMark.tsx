import { Bot } from "lucide-react";

/**
 * The assistant's mark: AI Task Manager's own logo glyph (the robot in the nav, the About
 * dialog and src/app/icon.svg) in the theme's brand colour. The assistant runs on whichever
 * provider the user picks, so it never carries a provider's logo or colours.
 */
export function AssistantMark({ className = "size-5" }: { className?: string }) {
  return <Bot className={`${className} shrink-0 text-brand`} aria-hidden="true" data-testid="assistant-mark" />;
}
