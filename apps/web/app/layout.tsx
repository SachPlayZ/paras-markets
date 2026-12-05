import type { ReactNode } from "react";

export const metadata = { title: "Paras", description: "Trade the event, not the candle." };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
