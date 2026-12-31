import { execSync } from "node:child_process";
import fs from "node:fs";

const SECRET_PATTERNS = [
  { name: "Google AIza API key", re: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: "Google AQ API key", re: /AQ\.[0-9A-Za-z_-]{20,}/ },
  { name: "sk- API key", re: /sk-[0-9A-Za-z_-]{20,}/ },
  { name: "Private key header", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

const ENV_EXAMPLE_PLACEHOLDER_KEYS = [
  "GEMINI_API_KEY",
  "JWT_ACCESS_SECRET",
  "S3_SECRET_KEY",
  "S3_ACCESS_KEY",
  "PRAMAAN_APP_PASSWORD",
  "PRAMAAN_SWEEPER_PASSWORD",
];

function getStagedFiles() {
  const out = execSync(
    "git diff --cached --name-only --diff-filter=ACM",
    { encoding: "utf8" }
  ).trim();
  return out ? out.split(/\r?\n/).filter(Boolean) : [];
}

function main() {
  const files = getStagedFiles();
  const findings = [];

  for (const file of files) {
    if (file === ".env" || file.startsWith(".env.") && file !== ".env.example") {
      findings.push(`${file}: real .env files must never be committed`);
      continue;
    }
    if (/\.(png|jpg|jpeg|pdf|webp|ico)$/i.test(file)) {
      continue;
    }

    let content = "";
    try {
      content = execSync(`git show :${JSON.stringify(file)}`, {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch {
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
    }

    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(line)) {
          findings.push(`${file}:${idx + 1} matches ${pat.name}`);
        }
      }

      if (file === ".env.example") {
        for (const key of ENV_EXAMPLE_PLACEHOLDER_KEYS) {
          const prefix = `${key}=`;
          if (line.startsWith(prefix)) {
            const val = line.slice(prefix.length).trim();
            if (
              val !== "" &&
              !val.startsWith("replace-with-") &&
              !val.startsWith("your-") &&
              !val.startsWith("<")
            ) {
              findings.push(
                `${file}:${idx + 1} ${key} must be empty or a placeholder (e.g. replace-with-...)`
              );
            }
          }
        }
      }
    });
  }

  if (findings.length > 0) {
    console.error("SECRET SCAN BLOCKED COMMIT (secret values are not printed):");
    for (const f of findings) {
      console.error(`  - ${f}`);
    }
    process.exit(1);
  }
}

main();
