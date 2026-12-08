import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // /conexion/docs lee los .mdx en runtime: sin esto no viajan a la función de Vercel.
  outputFileTracingIncludes: {
    "/conexion/docs/**": ["./docs/conexion/**/*.mdx"],
  },
  turbopack: {
    root: path.join(__dirname),
  },
};

export default nextConfig;
