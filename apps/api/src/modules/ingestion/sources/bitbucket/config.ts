import { z } from "zod";
export const BitbucketConfigSchema = z.object({
  workspace: z.string().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
  repo_slug: z.string().max(100).regex(/^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*)?$/).default(""),
  branch: z.string().max(255).regex(/^[^\u0000-\u001f\u007f]*$/).default(""),
});
