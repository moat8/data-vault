import { z } from "zod";
import { defineSourceOperation } from "./source-operation.js";

function operationTypes(): void {
  defineSourceOperation({description: "Type proof", effect: "read", inputSchema: z.strictObject({nativeId: z.string()}), resultSchema: z.strictObject({nativeId: z.string()}), requirements: {any_of: [{all: []}]}, execute: async (input, context) => {
    const id: string = input.nativeId;
    // @ts-expect-error schema-derived input cannot become a number
    const numeric: number = input.nativeId;
    // @ts-expect-error read context has no mutation dispatch
    context.mutate({});
    // @ts-expect-error no credential custody in a handler
    context.credentials.open();
    // @ts-expect-error no database repository in a handler
    context.database.query("select 1");
    void numeric;
    return {nativeId: id};
  }});
}
void operationTypes;
