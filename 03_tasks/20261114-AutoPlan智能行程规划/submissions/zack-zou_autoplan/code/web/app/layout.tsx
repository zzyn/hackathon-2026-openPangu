import type { Metadata } from "next";

import "./globals.css";
import { MetaProvider } from "@/components/meta-provider";
import Sidebar, { MobileNav } from "@/components/sidebar";
import { ThemeProvider } from "@/components/theme-provider";
import { TooltipProvider } from "@/components/ui/tooltip";

export const metadata: Metadata = {
  title: "AutoPlan 智能行程规划",
  description: "openPangu 驱动：理解需求 → 多站点路线 → 时间窗/天气/交通/住宿 → 可追溯的一天行程",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" className="h-full antialiased" suppressHydrationWarning>
      <body className="min-h-full">
        <ThemeProvider>
          <MetaProvider>
            <TooltipProvider>
              <div className="flex h-screen overflow-hidden">
                <Sidebar />
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                  <MobileNav />
                  <main className="thin-scroll flex-1 overflow-y-auto">{children}</main>
                </div>
              </div>
            </TooltipProvider>
          </MetaProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
