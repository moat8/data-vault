import { z } from "zod";
export const GitLabConfigSchema = z.object({
  project_id: z.string().max(20).regex(/^(?:[1-9]\d*)?$/).default("").describe("Optional numeric ID from the project's top Actions menu → Copy project ID. Leave blank to read membership projects."),
  branch: z.string().max(255).regex(/^[^\u0000-\u001f\u007f]*$/).default(""),
});
