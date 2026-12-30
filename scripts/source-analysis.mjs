import { tseslint } from "@borg/eslint-config";

function walk(source, filePath, visit) {
  const { ast, visitorKeys } = tseslint.parser.parseForESLint(source, { filePath });
  function traverse(node) {
    if (!node) return;
    visit(node);
    for (const key of visitorKeys[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(traverse);
      else traverse(child);
    }
  }
  traverse(ast);
}

export function importSpecifiers(source, filename) {
  const result = [];
  walk(source, filename, (node) => {
    let target;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
      case "ImportExpression":
        target = node.source;
        break;
      case "TSExternalModuleReference":
        target = node.expression;
        break;
      case "TSImportType":
        target = node.source ?? node.argument?.literal;
        break;
      case "CallExpression":
        if (node.callee.name === "require") target = node.arguments[0];
        break;
    }
    if (typeof target?.value === "string") result.push(target.value);
    if (target?.type === "TemplateLiteral") {
      result.push(target.quasis.map((part) => part.value.cooked).join("*"));
    }
  });
  return result;
}

// JSON Schema omits executable checks. Record their syntax separately so edits
// to inline callbacks are visible without depending on formatting or locations.
export function validationExpressions(source) {
  const expressions = [];
  walk(source, "contract.ts", (node) => {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return;
    const method = node.callee.property.name ?? node.callee.property.value;
    if (["refine", "superRefine", "check", "custom", "transform", "preprocess", "overwrite"].includes(method)) {
      expressions.push([method, node.arguments]);
    }
  });
  return JSON.stringify(expressions, (key, value) =>
    ["range", "loc", "parent", "raw"].includes(key) ? undefined : value);
}
