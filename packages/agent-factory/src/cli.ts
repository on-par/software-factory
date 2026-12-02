#!/usr/bin/env node
import { main, onTerminate } from './cli/main.js';

process.exitCode = await main(process.argv.slice(2), { onSignal: onTerminate });
