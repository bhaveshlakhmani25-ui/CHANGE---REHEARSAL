#!/usr/bin/env node
/**
 * Change Rehearsal CLI — Entry point
 *
 * Registers all commands via commander.
 * Corresponds to docs/BHAVESH_IMPLEMENTATION_PLAN.md §5.1
 */
import { Command } from "commander";
import { registerRunCommand } from "./commands/run.js";
import { registerInitCommand } from "./commands/init.js";

const program = new Command();

program
  .name("change-rehearsal")
  .description("Intent-driven behavioral diff for developer changes")
  .version("0.2.0");

registerRunCommand(program);
registerInitCommand(program);

await program.parseAsync(process.argv);
