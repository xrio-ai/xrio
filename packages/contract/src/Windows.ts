// SPDX-License-Identifier: MIT
/**
 * What a program on Windows needs to hold a file private there as the Engine
 * holds one: the read of an entry's kind, owner, access list and bytes from
 * one handle on it, and of the account this process runs as, through
 * `node:ffi` (`EntrySecurity`); and the judge of whether a file's access list
 * keeps it private to that account (`AccessList`); and a move of an entry
 * that never replaces another (`WindowsMove`). Apart from the package's
 * main entry, so that a program that imports only that entry, on any
 * system, loads none of it.
 *
 * @module
 */
export * from "./AccessList.ts"
export * from "./EntrySecurity.ts"
export * from "./WindowsMove.ts"
