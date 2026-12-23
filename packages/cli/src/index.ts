#!/usr/bin/env node
import { pathToFileURL } from 'url';
import { runCli } from './cli.js';

export * from './cli.js';

const isDirectEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  void runCli().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
