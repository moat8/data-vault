import { z } from "zod";

export const MAX_INSTRUCTIONS_BODY_BYTES = 8 * 1024 * 1024;

/** A complete, bounded snapshot; a failed read must never be interpreted as an empty set. */
export const instructionsSnapshotSchema = z.object({
  version: z.string().min(1).max(64),
  files: z.array(z.object({
    path: z.string().min(1).max(1024),
    content: z.string().max(250_000),
  })).min(2).max(256),
}).refine((snapshot) => snapshot.files.reduce((total, file) => total + file.content.length, 0) <= 1_000_000,
  "instruction snapshot is too large");

export type InstructionsSnapshotWire = z.infer<typeof instructionsSnapshotSchema>;
