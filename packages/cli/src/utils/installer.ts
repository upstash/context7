import { mkdir, writeFile } from "fs/promises";
import { resolve, dirname } from "path";

import type { Scope } from "../setup/agents.js";
import type { SkillFile } from "../types.js";
import { assertScopedPath } from "./project-path.js";
import { assertSkillNameInRoot } from "./skill-name.js";

/**
 * Writes a skill's files under `skillsRoot`. Every path is checked before the
 * first file is written, so a refused file never leaves a partly installed skill.
 */
export async function installSkillFiles(
  skillName: string,
  files: SkillFile[],
  skillsRoot: string,
  scope: Scope
): Promise<void> {
  const skillDir = assertSkillNameInRoot(skillsRoot, skillName);

  const targets: Array<{ filePath: string; content: string }> = [];
  for (const file of files) {
    const filePath = resolve(skillDir, file.path);

    // Prevent directory traversal — resolved path must stay within skillDir
    if (
      !filePath.startsWith(skillDir + "/") &&
      !filePath.startsWith(skillDir + "\\") &&
      filePath !== skillDir
    ) {
      throw new Error(`Skill file path "${file.path}" resolves outside the target directory`);
    }

    await assertScopedPath(scope, filePath);
    targets.push({ filePath, content: file.content });
  }

  for (const { filePath, content } of targets) {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  }
}
