import type { NextConfig } from "next";

// 生产：静态导出到 out/，由 Python server.py 统一提供页面与 /api
// 开发：pnpm dev 时把 /api 代理到本地 Python 服务（默认 8000 端口）
const isDev = process.env.NODE_ENV === "development";
const apiTarget = process.env.AUTOPLAN_API ?? "http://127.0.0.1:8000";

const nextConfig: NextConfig = {
  output: isDev ? undefined : "export",
  trailingSlash: true,
  images: { unoptimized: true },
  ...(isDev
    ? { rewrites: async () => [{ source: "/api/:path*", destination: `${apiTarget}/api/:path*` }] }
    : {}),
};

export default nextConfig;
