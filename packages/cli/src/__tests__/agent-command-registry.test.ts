import { describe, expect, test } from "vitest";
import { Command } from "commander";

import { registerSetupCommand, setupPickerConfig } from "../commands/setup.js";
import { registerRemoveCommand } from "../commands/remove.js";
import { ALL_AGENT_NAMES, LISTED_AGENT_NAMES, getAgent } from "../setup/agents.js";

function registeredLongOptions(command: Command): string[] {
  return command.options.flatMap((option) => (option.long ? [option.long] : []));
}

describe("agent command registry", () => {
  test.each([
    ["setup", registerSetupCommand],
    ["remove", registerRemoveCommand],
  ] as const)("%s exposes every registered agent flag", (commandName, register) => {
    const program = new Command();
    register(program);

    const command = program.commands.find((candidate) => candidate.name() === commandName);
    expect(command).toBeDefined();
    expect(registeredLongOptions(command!)).toEqual(
      expect.arrayContaining(ALL_AGENT_NAMES.map((name) => `--${name}`))
    );
  });

  test("the picker ranks every listed agent and the T3 shortcut exactly once", () => {
    const { choices } = setupPickerConfig(24, 80);
    expect(choices.map((choice) => choice.value).sort()).toEqual(
      [...LISTED_AGENT_NAMES, "t3"].sort()
    );
  });

  test("the picker reserves wrapped rows for the question, hint and shortcuts", () => {
    const { choices, pageSize } = setupPickerConfig(18, 16);
    expect(pageSize).toBe(8);
    expect(choices[0].description).toContain("↑↓ scroll");
  });

  test.each([10, 11])("the picker keeps choice rows ahead of the hint at %i×16", (rows) => {
    const { choices, pageSize } = setupPickerConfig(rows, 16);
    expect(pageSize).toBe(rows - 8);
    expect(choices.every((choice) => choice.description === undefined)).toBe(true);
  });

  test("the picker does not reserve a hint when the choices fit exactly", () => {
    const { choices } = setupPickerConfig(LISTED_AGENT_NAMES.length + 4, 80);
    expect(choices[0].description).toBeUndefined();
  });

  test("file-specific rule formatting belongs to the agent policy", () => {
    const cursorRule = getAgent("cursor").rule;
    expect(cursorRule.kind).toBe("file");
    if (cursorRule.kind === "file") {
      expect(cursorRule.contentPrefix).toBe(`---\nalwaysApply: true\n---\n\n`);
    }
  });
});
