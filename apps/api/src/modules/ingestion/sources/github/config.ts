import { z } from "zod";

export const GitHubConfigSchema = z.object({
  repo_name: z.string().min(3).max(200).regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/).describe("Use owner/repository, for example acme/demo. Do not paste a URL."),
  branch: z.string().max(255).regex(/^[^\u0000-\u001f\u007f]*$/).default(""),
  sync_pull_requests: z.boolean().default(false),
});
