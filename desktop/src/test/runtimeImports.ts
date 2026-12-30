import ts from 'typescript'

export function runtimeImports(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest)
  const specifiers = new Set<string>()

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      if (clause?.isTypeOnly || !ts.isStringLiteral(node.moduleSpecifier)) return
      if (!clause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.every(item => item.isTypeOnly)) return
      specifiers.add(node.moduleSpecifier.text)
      return
    }
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) return
      const bindings = node.exportClause
      if (bindings && ts.isNamedExports(bindings) && bindings.elements.every(item => item.isTypeOnly)) return
      specifiers.add(node.moduleSpecifier.text)
      return
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = node.arguments[0]
      if (specifier && ts.isStringLiteralLike(specifier)) specifiers.add(specifier.text)
      return
    }
    ts.forEachChild(node, visit)
  }

  visit(source)
  return [...specifiers]
}
