// Chat with the platform assistant (src/components/chat/ChatApp.tsx). `?c=<id>` opens a
// conversation.
import { Suspense } from "react";
import type { Metadata } from "next";
import { ChatApp } from "@/components/chat/ChatApp";

export const metadata: Metadata = { title: "Chat · AI Task Manager" };

export default function ChatPage() {
  return (
    <Suspense>
      <ChatApp />
    </Suspense>
  );
}
