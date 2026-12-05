import type { GraphRow } from "./types";

export type AncestrySegments = {
  node: boolean;
  incoming: number[];
  through: number[];
  outgoingIndices: number[];
};

export function graphAncestry(
  rows: GraphRow[],
  first: string,
  second: string,
): { segments: Map<string, AncestrySegments>; incomplete: boolean };
