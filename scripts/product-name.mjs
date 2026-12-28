const productOrService = /EchoFlow (?:AgentMates|SiHub|控制台|console)(?!\w)\/?/g
const brandLabel = /(?:(?:品牌|组织)(?:名(?:称)?)?[：:为 ]+|\b[Bb]rand(?: name)?: *)`?EchoFlow(?![\w-])/g
const brandDescription = /EchoFlow (?:品牌|公司|[Bb]rand\b)/g
const shorthand = /(?<![\w@./\\-])(?:EchoFlow(?:Code|-?AgentMates)?|AgentMates)(?![\w/\\-])/

export function hasProductShorthand(text) {
  const remaining = text
    .replace(productOrService, '\0')
    .replace(brandLabel, '\0')
    .replace(brandDescription, '\0')
    .replace(/\bcd[ \t]+EchoFlow-AgentMates\b/g, '\0')
  return shorthand.test(remaining)
}
