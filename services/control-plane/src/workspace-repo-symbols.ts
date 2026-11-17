import path from "node:path";
import type tsTypes from "typescript";
import { loadTypeScript } from "./workspace-code-files.js";

export interface RepoSymbol { kind: string; name: string; line: number; exported: boolean }

const TS_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
export const REPO_MAP_EXTENSIONS: ReadonlySet<string> = new Set([...TS_EXT, ".py", ".go", ".rs", ".java", ".cs", ".kt", ".kts"]);

function lineOf(source: tsTypes.SourceFile, node: tsTypes.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function tsSymbols(ts: typeof tsTypes, file: string, text: string): RepoSymbol[] {
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, /\.[cm]?jsx?$/u.test(file) ? ts.ScriptKind.JS : kind);
  const out: RepoSymbol[] = [];
  for (const node of source.statements) {
    const exported = Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    const add = (k: string, name: string | undefined, at: tsTypes.Node = node): void => {
      if (name) out.push({ kind: k, name, line: lineOf(source, at), exported });
    };
    if (ts.isFunctionDeclaration(node)) add("function", node.name?.text);
    else if (ts.isInterfaceDeclaration(node)) add("interface", node.name.text);
    else if (ts.isTypeAliasDeclaration(node)) add("type", node.name.text);
    else if (ts.isEnumDeclaration(node)) add("enum", node.name.text);
    else if (ts.isModuleDeclaration(node)) add("namespace", node.name.getText(source));
    else if (ts.isClassDeclaration(node)) {
      add("class", node.name?.text);
      for (const member of node.members) {
        if ((ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)) && member.name && ts.isIdentifier(member.name)
          && !ts.getModifiers(member as tsTypes.HasModifiers)?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)) {
          out.push({ kind: "method", name: `${node.name?.text ?? "default"}.${member.name.text}`, line: lineOf(source, member), exported: false });
        }
      }
    } else if (ts.isVariableStatement(node)) {
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const callable = decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
        if (callable || exported) add(callable ? "function" : isConst ? "const" : "var", decl.name.text, decl);
      }
    }
  }
  return out;
}

const PATTERNS: Record<string, Array<[string, RegExp]>> = {
  ".py": [["class", /^class\s+([A-Za-z_]\w*)/u], ["function", /^(?:async\s+)?def\s+([A-Za-z_]\w*)/u]],
  ".go": [["function", /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/u], ["type", /^type\s+([A-Za-z_]\w*)/u]],
  ".rs": [["function", /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/u],
    ["struct", /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/u], ["enum", /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/u],
    ["trait", /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/u]],
  ".java": [["class", /^\s*(?:(?:public|protected|private|abstract|final|static|sealed)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/u],
    ["method", /^\s{0,8}(?:(?:public|protected|private|static|final|abstract|synchronized)\s+)+[\w<>\[\],.? ]+\s+([A-Za-z_]\w*)\s*\([^;]*$/u]],
  ".cs": [["class", /^\s*(?:(?:public|internal|protected|private|abstract|sealed|static|partial)\s+)*(?:class|interface|enum|struct|record)\s+([A-Za-z_]\w*)/u],
    ["method", /^\s{0,12}(?:(?:public|internal|protected|private|static|async|override|virtual|abstract)\s+)+[\w<>\[\],.? ]+\s+([A-Za-z_]\w*)\s*\([^;]*$/u]],
  ".kt": [["class", /^\s*(?:(?:public|internal|private|protected|abstract|open|data|sealed|enum)\s+)*(?:class|interface|object)\s+([A-Za-z_]\w*)/u],
    ["function", /^\s*(?:(?:public|internal|private|protected|override|suspend|inline|open)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)/u]],
};
PATTERNS[".kts"] = PATTERNS[".kt"];
const TS_FALLBACK: Array<[string, RegExp]> = [
  ["class", /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/u],
  ["function", /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/u],
  ["interface", /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/u],
  ["type", /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/u],
  ["enum", /^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/u],
  ["function", /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/u],
  ["const", /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/u],
];
for (const ext of TS_EXT) PATTERNS[ext] = TS_FALLBACK;

function regexSymbols(ext: string, text: string): RepoSymbol[] {
  const patterns = PATTERNS[ext] ?? [];
  const out: RepoSymbol[] = [];
  text.split(/\r?\n/u).forEach((line, index) => {
    if (line.length > 300) return;
    for (const [kind, pattern] of patterns) {
      const match = pattern.exec(line);
      if (!match) continue;
      const name = match[1];
      const exported = ext === ".py" ? !name.startsWith("_")
        : ext === ".go" ? /^[A-Z]/u.test(name)
        : ext === ".rs" ? /^\s*pub/u.test(line)
        : TS_EXT.has(ext) ? /^export\b/u.test(line)
        : !/\bprivate\b/u.test(line);
      out.push({ kind, name, line: index + 1, exported });
      break;
    }
  });
  return out;
}

export function extractSymbols(file: string, text: string): RepoSymbol[] {
  const ext = path.extname(file).toLowerCase();
  try {
    const ts = TS_EXT.has(ext) ? loadTypeScript() : null;
    return ts ? tsSymbols(ts, file, text) : regexSymbols(ext, text);
  } catch {
    return [];
  }
}

export function identifierCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(/[A-Za-z_$][\w$]{2,}/gu)) counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  return counts;
}
