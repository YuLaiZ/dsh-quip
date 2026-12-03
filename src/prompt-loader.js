import { readFileSync } from 'node:fs'

const COMMON_SECTIONS = [
  'skip-sentinel', 'neutral-fallbacks', 'output-rules-header', 'output-rule-length',
  'output-rule-facts', 'output-rule-format', 'output-rule-format-force-language',
  'output-rule-skip', 'recent-quips-preamble', 'recent-context-header', 'material-closing',
]

/** 按二级标题切段，保留正文内部的换行和空白。 */
export function parsePromptSections(markdown, required, source = 'Markdown') {
  const sections = Object.create(null)
  let key
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      key = heading[1]
      if (Object.hasOwn(sections, key)) throw new Error(`${source}: duplicate section ${key}`)
      sections[key] = []
    } else if (key !== undefined) {
      sections[key].push(line)
    }
  }
  for (const [name, lines] of Object.entries(sections)) {
    while (lines.length > 0 && lines[0].trim() === '') lines.shift()
    while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
    sections[name] = lines.join('\n')
  }
  for (const name of required) {
    if (!sections[name]) throw new Error(`${source}: missing or empty section ${name}`)
  }
  return sections
}

export function parseFallbackList(body, source) {
  const lines = body.split('\n').filter((line) => line.trim() !== '')
  if (lines.length === 0 || lines.some((line) => !line.startsWith('- ') || line.slice(2).trim() === '')) {
    throw new Error(`${source}: expected a non-empty list of "- " entries`)
  }
  return lines.map((line) => line.slice(2).trim())
}

export function renderPromptTemplate(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (token, key) => Object.hasOwn(values, key) ? String(values[key]) : token)
}

function readSections(path, required, baseDir) {
  return parsePromptSections(readFileSync(new URL(path, baseDir), 'utf8'), required, path)
}

export function loadPromptPresets(styleIds, baseDir = new URL('../prompts/', import.meta.url)) {
  const languages = ['zh', 'en']
  const common = {}
  const styles = { zh: {}, en: {} }
  for (const lang of languages) {
    const path = `common/${lang}.md`
    const sections = readSections(path, COMMON_SECTIONS, baseDir)
    sections['neutral-fallbacks'] = parseFallbackList(sections['neutral-fallbacks'], `${path}: neutral-fallbacks`)
    const lengthToken = lang === 'zh' ? '{{maxChars}}' : '{{maxWords}}'
    for (const [name, token] of [['output-rule-length', lengthToken], ['output-rule-skip', '{{skipSentinel}}']]) {
      if (!sections[name].includes(token)) throw new Error(`${path}: section ${name} requires ${token}`)
    }
    common[lang] = sections
  }
  const required = languages.flatMap((lang) => [`${lang}:system`, `${lang}:fallbacks`])
  for (const id of styleIds) {
    const path = `styles/${id}.md`
    const sections = readSections(path, required, baseDir)
    for (const lang of languages) {
      styles[lang][id] = {
        system: sections[`${lang}:system`].split('\n').map((line) => line.trim()).filter(Boolean),
        fallbacks: parseFallbackList(sections[`${lang}:fallbacks`], `${path}: ${lang}:fallbacks`),
      }
    }
  }
  return { common, styles }
}
