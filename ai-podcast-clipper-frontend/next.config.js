import "./src/env.js";

/** @type {import("next").NextConfig} */
const config = {
  // The V1 renderer shells out to FFmpeg and needs a writable .tmp directory,
  // so the app is deployed as a container, not as serverless functions.
  output: "standalone",
};

export default config;
