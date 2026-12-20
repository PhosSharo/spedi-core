import type { Metadata } from "next";
import { DM_Sans, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { cn } from "@/lib/utils";
import { DashboardLayout } from "./components/dashboard-layout";

export const dynamic = "force-dynamic";

const dmSans = DM_Sans({ subsets: ["latin"], variable: "--font-sans" });
const jetbrainsMono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono" });

export const metadata: Metadata = {
  title: "SPEDI Dashboard",
  description: "Advanced Orchestration for Autonomous Systems",
};

function readRuntimeEnv(parts: string[]): string {
  const key = parts.join("_");
  return (process.env[key] ?? "").trim();
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Read env dynamically at request time so Turbopack cannot constant-fold build-time NEXT_PUBLIC_API_URL
  const runtimeApiUrl =
    readRuntimeEnv(["NEXT", "PUBLIC", "API", "URL"]) ||
    readRuntimeEnv(["PUBLIC", "API", "URL"]);

  return (
    <html lang="en" className={cn(dmSans.variable, "font-sans", jetbrainsMono.variable, "dark")}>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `window.__SPEDI_API_URL__=${JSON.stringify(runtimeApiUrl)};`,
          }}
        />
      </head>
      <body className="font-sans antialiased text-zinc-50 bg-background overflow-hidden h-screen flex">
        <DashboardLayout>
          {children}
        </DashboardLayout>
      </body>
    </html>
  );
}
