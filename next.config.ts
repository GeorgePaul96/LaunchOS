import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  serverExternalPackages: ["@electric-sql/pglite", "pg", "ffmpeg-static"],
};
export default nextConfig;
