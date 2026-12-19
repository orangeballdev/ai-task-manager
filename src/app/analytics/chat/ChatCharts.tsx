"use client";

import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { ChatActivityBucket } from "@/lib/chat-telemetry";

const COLORS = { messages: "#34d399", conversations: "#60a5fa", toolCalls: "#a78bfa" };
const tooltipStyle = { background: "#1a1a1a", border: "1px solid #333", borderRadius: 8, fontSize: 12 };

/** Messages, conversations and tool calls per day; the tooltip adds failed turns. */
export function ChatActivityChart({ data, emptyText }: { data: ChatActivityBucket[]; emptyText: string }) {
  if (!data.some((d) => d.messages > 0 || d.toolCalls > 0 || d.conversations > 0)) {
    return <p className="text-sm text-muted-foreground py-8 text-center">{emptyText}</p>;
  }
  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" />
        <XAxis dataKey="label" tick={{ fontSize: 11, fill: "#888" }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
        <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: "#888" }} tickLine={false} axisLine={false} width={32} />
        <Tooltip
          contentStyle={tooltipStyle}
          content={({ active, payload, label }) => {
            if (!active || !payload?.length) return null;
            const b = payload[0].payload as ChatActivityBucket;
            return (
              <div style={tooltipStyle} className="px-3 py-2 flex flex-col gap-0.5">
                <span className="font-medium">{label}</span>
                <span style={{ color: COLORS.conversations }}>{b.conversations} conversation{b.conversations === 1 ? "" : "s"}</span>
                <span style={{ color: COLORS.messages }}>{b.messages} message{b.messages === 1 ? "" : "s"}</span>
                <span style={{ color: COLORS.toolCalls }}>{b.toolCalls} tool call{b.toolCalls === 1 ? "" : "s"}</span>
                {b.errors > 0 && <span className="text-red-400">{b.errors} failed turn{b.errors === 1 ? "" : "s"}</span>}
              </div>
            );
          }}
        />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        <Bar dataKey="conversations" name="Conversations" fill={COLORS.conversations} radius={[3, 3, 0, 0]} />
        <Bar dataKey="messages" name="Messages" fill={COLORS.messages} radius={[3, 3, 0, 0]} />
        <Bar dataKey="toolCalls" name="Tool calls" fill={COLORS.toolCalls} radius={[3, 3, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}
