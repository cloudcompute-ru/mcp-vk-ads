// The Composer entry point is always managed/read-only, irrespective of ambient flags.
// index.ts requires an explicit token and disables telemetry and credential-file reads.
process.env.VK_ADS_MANAGED_READ_ONLY = "1";
await import("./index.js");
export {};
