import { mkdir, writeFile } from "fs/promises";
import { relative, resolve, dirname } from "path";

import type { AgentTarget } from "../setup/agents.js";
import type { SkillFile } from "../types.js";
import { assertSkillNameInRoot } from "./skill-name.js";

/**
 * Writes a skill's files under `skillsRoot`. Every path is checked before the
 * first file is written, so a refused file never leaves a partly installed skill.
 */
export async function installSkillFiles(
  skillName: string,
  files: SkillFile[],
  skillsRoot: AgentTarget
): Promise<void> {
  const skillDir = assertSkillNameInRoot(skillsRoot.path, skillName);

  const writes: Array<{ filePath: string; content: string }> = [];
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

    const target = skillsRoot.child(relative(skillsRoot.path, filePath));
    writes.push({ filePath: await target.checked("write"), content: file.content });
  }

  for (const { filePath, content } of writes) {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  }
}
