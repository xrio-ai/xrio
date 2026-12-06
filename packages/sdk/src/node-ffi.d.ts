// SPDX-License-Identifier: MIT
/**
 * `node:ffi`, Node's foreign function interface, which Node 26.1 added and
 * which Node 24's types, the ones the packages compile against, do not
 * declare. The key file's read on Windows loads it and gives it on, as an
 * object it does not read, to the contract's `functionsOf`, which checks
 * that it holds what the read calls (`hasFfi`).
 */
declare module "node:ffi" {}
