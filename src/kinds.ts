// Copyright (C) 2026 Stephen Abernethy
// SPDX-License-Identifier: AGPL-3.0-only

/** Node kinds and the id prefix each one gets (dec-1, req-4, ...). */
export const KINDS = {
  requirement: "req",
  decision: "dec",
  component: "comp",
  file: "file",
  step: "step",
  change: "chg",
  note: "note",
} as const;
export type Kind = keyof typeof KINDS;
