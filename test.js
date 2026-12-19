const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const path = require('path');
const util = require('util');

const lodash = require('lodash')

const ourbigbook = require('./index')
const {
  DIR_PREFIX,
  FILE_PREFIX,
  RAW_PREFIX,
} = ourbigbook
const ourbigbook_nodejs = require('./nodejs');
const ourbigbook_nodejs_front = require('./nodejs_front');
const ourbigbook_nodejs_webpack_safe = require('./nodejs_webpack_safe');
const theme = require('./runtime_common')
const { OurbigbookEditor, getMarkupEdit, applyEditorMarkup } = require('./editor')
const { markdownToOurbigbook } = ourbigbook
const markdownRoundTripFixtures = []
const { TMP_DIRNAME } = ourbigbook_nodejs_webpack_safe
const { DbProviderBase, read_include, retryWebApiRequest, WebApi } = require('./web_api');
const {
  assertRows,
  assert_xpath,
  xpath_header,
  xpath_header_split,
  xpath_header_parent,
} = require('./test_lib')

const MAKE_GIT_REPO_PRE_EXEC = [
  ['git', ['init']],
  ['git', ['add', '.']],
  ['git', ['commit', '-m', '0']],
  ['git', ['remote', 'add', 'origin', 'git@github.com:ourbigbook/ourbigbook-generate.git']],
]
it('Font Awesome declarations are only emitted by bundled stylesheets', function () {
  this.timeout(10000)
  const sass = require('sass')
  for (const [file, expected] of [
    ['ourbigbook.common.scss', 0],
    ['main.scss', 0],
    ['editor.scss', 0],
    ['ourbigbook.scss', 3],
    ['web/style.scss', 3],
  ]) {
    const css = sass.renderSync({
      file: path.join(__dirname, file),
      includePaths: [path.join(__dirname, 'node_modules'), path.dirname(__dirname)],
      outputStyle: 'compressed',
    }).css.toString()
    const fonts = css.match(/@font-face\{font-family:fa-[^}]+\}/g) || []
    assert.strictEqual(fonts.length, expected, file)
    if (expected) {
      for (const font of ['brands-400', 'regular-400', 'solid-900']) {
        assert(fonts.some(rule => rule.includes(`fa-${font}.woff2`)), file)
      }
    } else {
      assert(!css.includes('fontawesome-free/webfonts'), file)
    }
  }
})
it('KaTeX font faces stay global in static and nested Web stylesheets', function () {
  this.timeout(10000)
  const sass = require('sass')
  const katex = require('katex')
  // Negation uses a private-use glyph which becomes a missing-character square
  // without KaTeX_Main, even when ordinary letters appear to render correctly.
  assert(katex.renderToString(String.raw`x\ne0`).includes('\ue020'))
  const fontFaces = css => (css.match(/@font-face\s*\{[^{}]*\}/g) || [])
    .filter(rule => /font-family:\s*["']?KaTeX_/.test(rule))
  const expected = fontFaces(fs.readFileSync(require.resolve('katex/dist/katex.css'), 'utf8'))
  assert(expected.length > 0)
  for (const file of ['ourbigbook.scss', 'web/style.scss']) {
    const css = sass.renderSync({
      file: path.join(__dirname, file),
      includePaths: [path.join(__dirname, 'node_modules'), path.dirname(__dirname)],
    }).css.toString()
    const actual = fontFaces(css)
    assert.strictEqual(actual.length, expected.length, file)
    for (const font of expected) {
      const url = font.match(/url\(([^)]+\.woff2)\)/)[1]
      assert(actual.some(rule => rule.includes(url)), `${file}: missing global font face for ${url}`)
    }
    assert(actual.some(rule => /font-family:\s*["']?KaTeX_Main["']?;/.test(rule) && rule.includes('KaTeX_Main-Regular.woff2')), file)
  }
})
const PATH_SEP = ourbigbook.Macro.HEADER_SCOPE_SEPARATOR

describe('WebApi retries', function () {
  it('retries HTTP 503 three times before succeeding', async function () {
    const http = require('http')
    let requests = 0
    const server = http.createServer((req, res) => {
      requests++
      res.statusCode = requests <= 3 ? 503 : 200
      res.setHeader('Content-Type', 'application/json')
      res.end('{}')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const logs = []
    try {
      const webApi = new WebApi({
        hostname: '127.0.0.1',
        port: server.address().port,
        retries: 3,
        retryDelayMs: 1,
        retryLog: message => logs.push(message),
        validateStatus: () => true,
      })
      assert.strictEqual((await webApi.min()).status, 200)
      assert.strictEqual(requests, 4)
      assert.strictEqual(logs.length, 3)
      assert(logs.every((message, i) => message.includes(`retry ${i + 1}/3`)))
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('awaits and retries asynchronous connection errors only', async function () {
    let requests = 0
    const sleeps = []
    const response = await retryWebApiRequest(async () => {
      requests++
      if (requests < 3) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
      return { status: 200 }
    }, {
      retries: 3,
      retryDelayMs: 1000,
      sleep: async milliseconds => sleeps.push(milliseconds),
      log: () => {},
    })
    assert.strictEqual(response.status, 200)
    assert.strictEqual(requests, 3)
    assert.deepStrictEqual(sleeps, [1000, 1000])

    requests = 0
    assert.strictEqual((await retryWebApiRequest(async () => {
      requests++
      return { status: 500 }
    }, { retries: 3 })).status, 500)
    assert.strictEqual(requests, 1)
  })
})

describe('theme', function () {
  it('toggles, persists, and updates every toggle button', function () {
    const attributes = new Map()
    const buttons = [{}, {}]
    const values = new Map()
    const doc = {
      documentElement: {
        getAttribute: key => attributes.get(key) || null,
        removeAttribute: key => attributes.delete(key),
        setAttribute: (key, value) => attributes.set(key, value),
      },
      getElementsByClassName: className => {
        assert.strictEqual(className, theme.THEME_TOGGLE_CLASS)
        return buttons
      },
      querySelector: () => null,
    }
    const storage = {
      getItem: key => values.get(key) || null,
      setItem: (key, value) => values.set(key, value),
    }

    assert.strictEqual(theme.setTheme(theme.THEME_DARK, { doc, storage }), theme.THEME_DARK)
    assert.strictEqual(attributes.get(theme.THEME_ATTRIBUTE), theme.THEME_DARK)
    assert.strictEqual(values.get(theme.THEME_STORAGE_KEY), theme.THEME_DARK)
    assert.deepStrictEqual(buttons.map(button => button.textContent), [' Light theme', ' Light theme'])

    assert.strictEqual(theme.toggleTheme({ doc, storage }), theme.THEME_LIGHT)
    assert.strictEqual(attributes.has(theme.THEME_ATTRIBUTE), false)
    assert.strictEqual(values.get(theme.THEME_STORAGE_KEY), theme.THEME_LIGHT)
    assert.deepStrictEqual(buttons.map(button => button.textContent), [' Dark theme', ' Dark theme'])
  })
})

describe('toc runtime', function () {
  it('renders branches closed', function () {
    const html = ourbigbook.renderTocFromEntryList({
      entry_list: [{
        content: 'Child',
        has_child: true,
        href: ' href="/user/child"',
        closed: true,
        level: 1,
        target_id: 'user/child',
      }],
      hasSearch: false,
    })
    assert(html.includes('<li class="has-child close">'))
  })

  it('marks preloaded branches and the ToC root for lazy expansion', function () {
    const html = ourbigbook.renderTocFromEntryList({
      entry_list: [{
        content: 'Child',
        closed: true,
        has_child: true,
        href: ' href="/user/child"',
        lazy: true,
        level: 1,
        target_id: 'user/child',
      }],
      hasSearch: false,
      toplevelLazy: true,
    })
    assert(html.includes('<li class="has-child toplevel lazy">'))
    assert(html.includes('<li class="has-child close lazy">'))
  })

  it('cycles summarized, closed, and recursively open states', function () {
    const leaf = { closed: false, hasChildren: false }
    const closedBranch = { closed: true, hasChildren: true }
    const openBranch = { closed: false, hasChildren: true }

    assert.strictEqual(
      theme.tocClickNextState(false, [leaf, closedBranch]),
      theme.TOC_STATE_CLOSED,
    )
    assert.strictEqual(
      theme.tocClickNextState(true, [leaf, closedBranch]),
      theme.TOC_STATE_OPEN,
    )
    assert.strictEqual(
      theme.tocClickNextState(false, [leaf, openBranch]),
      theme.TOC_STATE_SUMMARIZED,
    )
    assert.strictEqual(
      theme.tocClickNextState(false, [leaf, closedBranch, openBranch]),
      theme.TOC_STATE_SUMMARIZED,
    )
  })
})

class SplitWebArticlesDbProvider extends DbProviderBase {
  constructor(existingIds={}) {
    super()
    Object.assign(this.id_cache, existingIds)
    for (const id in existingIds) {
      this.db_ids.add(id)
    }
  }
  async get_noscopes_base_fetch() { return [] }
  async get_refs_to_fetch() { return [] }
  async fetch_files() {}
  async fetch_header_tree_ids() { return [] }
  async fetch_ancestors() { return [] }
  build_header_tree() { return [] }
  fetch_ancestors_build_tree() { return [] }
  get_refs_to() { return [] }
}

describe('splitWebArticles', function () {
  it('splits source and orders parents before children', async function () {
    const { articles, extra_returns } = await ourbigbook.splitWebArticles(`= Root

Root body.

== Child

Child body.

=== Grandchild

Grandchild body.

== Second child

= Second root

Second root body.

== Second root child

Second root child body.
`, {
      body_only: true,
      db_provider: new SplitWebArticlesDbProvider(),
      input_path: '@user/root.bigb',
      ref_prefix: '@user',
    })
    assert.deepStrictEqual(extra_returns.errors, [])
    assert.deepStrictEqual(articles.map(article => ({
      bodySource: article.bodySource,
      id: article.ast.id,
      parentId: article.parent?.ast.id,
      previousSiblingId: article.previousSibling?.ast.id,
      titleSource: article.titleSource,
    })), [
      { bodySource: 'Root body.\n', id: '@user/root', parentId: undefined, previousSiblingId: undefined, titleSource: 'Root' },
      { bodySource: 'Child body.\n', id: 'child', parentId: '@user/root', previousSiblingId: undefined, titleSource: 'Child' },
      { bodySource: 'Grandchild body.\n', id: 'grandchild', parentId: 'child', previousSiblingId: undefined, titleSource: 'Grandchild' },
      { bodySource: '', id: 'second-child', parentId: '@user/root', previousSiblingId: 'child', titleSource: 'Second child' },
      { bodySource: 'Second root body.\n', id: 'second-root', parentId: '@user/root', previousSiblingId: 'second-child', titleSource: 'Second root' },
      { bodySource: 'Second root child body.\n', id: 'second-root-child', parentId: 'second-root', previousSiblingId: undefined, titleSource: 'Second root child' },
    ])
  })

  it('reports existing header and explicit macro IDs as converter errors', async function () {
    const existing_extra_returns = {}
    await ourbigbook.convert(`= Existing header

\\Image[https://example.com/image.png]{id=existing-image}
`, {
      input_path: '@user/existing-header.bigb',
      path_sep: '/',
      ref_prefix: '@user',
      render: false,
    }, existing_extra_returns)
    const extra_returns = {}
    await ourbigbook.convert(`= Root

\\Image[https://example.com/image.png]{id=existing-image}

== Existing header
`, {
      body_only: true,
      check_db_ids: true,
      db_provider: new SplitWebArticlesDbProvider({
        '@user/existing-header': existing_extra_returns.ids['@user/existing-header'],
        '@user/existing-image': existing_extra_returns.ids['@user/existing-image'],
      }),
      forbid_include: 'Includes are disabled',
      input_path: '@user/root.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK,
      path_sep: '/',
      ref_prefix: '@user',
      render_metadata: false,
      webMode: true,
    }, extra_returns)
    assert.deepStrictEqual(extra_returns.errors.map(error => ({
      line: error.source_location.line,
      message: error.message,
    })), [
      { line: 3, message: 'ID already taken: "@user/existing-image"' },
      { line: 5, message: 'ID already taken: "@user/existing-header"' },
    ])
  })

  it('does not throw while a magic link is being typed', async function () {
    const home_extra_returns = {}
    await ourbigbook.convert('= Home', {
      input_path: '@user/index.bigb',
      path_sep: '/',
      ref_prefix: '@user',
      render: false,
      webMode: true,
    }, home_extra_returns)
    for (const body of ['<', '<a', '<asdf>']) {
      const db_provider = new SplitWebArticlesDbProvider({
        '@user': home_extra_returns.ids['@user'],
      })
      const extra_returns = {}
      await ourbigbook.convert(`= New

${body}`, {
        body_only: true,
        db_provider,
        forbid_include: 'Includes are disabled',
        input_path: '@user/new.bigb',
        path_sep: '/',
        ref_prefix: '@user',
        render_metadata: false,
        webMode: true,
      }, extra_returns)
      assert(extra_returns.errors.length > 0)
    }
  })
})

describe('Markdown and AsciiDoc formats', function () {
  it('editable Markdown prefers shorthand', async function () {
    for (const [source, expected] of [
      ['\\b[bold, with punctuation!]', '**bold, with punctuation!**\n'],
      ['\\Ul[\\L[one]\\L[two]]', '- one\n- two\n'],
      ['\\Ol[\\L[one]\\L[two]]', '1. one\n2. two\n'],
      ['\\c[[index.html]]', '`index.html`\n'],
      ['\\c[[a`b]]', '``a`b``\n'],
      ['\\Q[quote]', '> quote\n'],
      ['Roses are red\nViolets are blue', 'Roses are red  \nViolets are blue\n'],
      ['* one\n  * nested\n* two', '- one\n  - nested\n- two\n'],
      ['\\a[https://github.com/ourbigbook/ourbigbook][open source]', 'https://github.com/ourbigbook/ourbigbook[open source]\n'],
      ['\\a[https://johnsmith.github.io/template]', 'https://johnsmith.github.io/template\n'],
      ['= Publish\n\n\\x[publish]{magic}', '# Publish\n\n[[publish]]\n'],
      ['\\x[personal knowledge bases]{topic}', '[[#personal knowledge bases]]\n'],
      ['\\x[personal knowledge bases][my \\b[notes]]{topic}', '[[#personal knowledge bases|my **notes**]]\n'],
      ['\\Image[logo.png]', '![](logo.png)\n'],
      [
        '= OurBigBook Project\n\n== Project logo\n\n\\Image[logo.png]\n{title=<project logo>[Logo of] the <OurBigBook Project>}\n{height=150}',
        '# OurBigBook Project\n\n## Project logo\n\n![](logo.png)\n{title=[[project logo|Logo of]] the [[OurBigBook Project]]}\n{height=150}\n',
      ],
    ]) {
      const original = {}, reparsed = {}, exported = {}
      const markdown = await ourbigbook.convert(source, { output_format: 'md', body_only: true }, exported)
      assert.deepStrictEqual(exported.errors, [])
      assert.strictEqual(markdown, expected)
      const html = await ourbigbook.convert(source, { body_only: true }, original)
      const roundTripHtml = await ourbigbook.convert(await markdownToOurbigbook(markdown), { body_only: true }, reparsed)
      assert.deepStrictEqual(reparsed.errors, [])
      assert.deepStrictEqual(sourceAst(reparsed.ast), sourceAst(original.ast))
      assert.strictEqual(roundTripHtml, html)
    }
  })
  // Compare the semantic tree, not source coordinates or parser bookkeeping.
  // Keep every macro and argument (including paragraph grouping), text, IDs,
  // and scope. Do not normalize away differences in rendered meaning.
  function sourceAst(ast) {
    return {
      macro: ast.macro_name,
      text: ast.text,
      id: ast.id,
      scope: ast.scope,
      args: Object.fromEntries(Object.entries(ast.args)
        // A terminating [] on a no-content line break is only lexical.
        .filter(([name, arg]) => !(ast.macro_name === 'br' && name === 'content' && arg.asts.length === 0))
        .map(([name, arg]) => [name, arg.asts.map(sourceAst)])),
    }
  }
  it('editable Markdown AST round trip: existing standalone syntax corpus', async function () {
    this.timeout(30000)
    let checked = 0
    for (const [description, source] of markdownRoundTripFixtures) {
      const original = {}, exported = {}, reparsed = {}
      const options = { body_only: true }
      const html = await ourbigbook.convert(source, options, original)
      // This corpus also contains intentionally invalid input and fixtures
      // requiring other files/options. Dedicated tests cover those separately.
      if (original.errors.length) continue
      const markdown = await ourbigbook.convert(source, { ...options, output_format: ourbigbook.OUTPUT_FORMAT_MARKDOWN }, exported) || ''
      const message = `${description}\nBigB:\n${source}\nMarkdown:\n${markdown}`
      assert.deepStrictEqual(exported.errors, [], message)
      const roundTripHtml = await ourbigbook.convert(await markdownToOurbigbook(markdown), options, reparsed)
      assert.deepStrictEqual(reparsed.errors, [], message)
      assert.deepStrictEqual(sourceAst(reparsed.ast), sourceAst(original.ast), message)
      assert.strictEqual(roundTripHtml, html, message)
      checked++
    }
    assert(checked > 100, `Only checked ${checked} standalone fixtures`)
    this.test.title += ` (${checked} fixtures)`
  })
  for (const [name, source] of [
    ['empty', ''],
    ['paragraphs', 'First paragraph.\n\nSecond paragraph.'],
    ['emphasis', 'Hello \\b[bold \\i[nested]] and \\i[italic] world.'],
    ['punctuation', '\\c[[* _ [x](y) # + - ! < > &]] and escaped \\*stars\\*.'],
    ['code in paragraph', 'Before:\n``\na[b]\\c\n``\nafter.'],
    ['separate code', 'Before.\n\n``\ncode\n``\n\nAfter.'],
    ['inline code and math', 'A `code` and $x^2$ formula.'],
    ['block math', 'Before:\n$$\nx^2\n$$\nafter.'],
    ['quote in paragraph', 'Before:\n\\Q[First.\n\nSecond.]\nafter.'],
    ['list in paragraph', 'Before:\n\\Ul[\\L[one]\\L[two]]\nafter.'],
    ['nested list', '* one\n  * nested\n* two'],
    ['ordered list', '\\Ol[\\L[first]\\L[second]]'],
    ['rich feature list', '\\b[Notable features]:\n\\Ol[\\L[First.\n\n\\Image[logo.png]{title=My logo}{height=150}]\\L[Local editing:\n\\Ul[\\L[Web]\\L[Static]]\nThis text is outside the nested list.\n\nAnother paragraph.]]'],
    ['code whitespace', '\\c[[ leading]] \\c[[trailing ]] \\c[[ both ]] \\c[[   ]]'],
    ['code in heading', '= \\c[[\\a]] macro\n\n\\c[[http://example.com]]'],
    ['code delimiters in secondary title', '= Code\n{title2=\\c[[``]], \\c[[`]], `\\C`, `\\c`}'],
    ['named argument order and generated IDs', '= Root\n{title2=Secondary}\n{tag=Target}\n\n== Target'],
    ['separate lists', 'First:\n* one\n\n* two'],
    ['literal URL code block', '``\nhttp://example.com\n``'],
    ['example followed by wikilink', '= Root\n\n\\OurBigBookExample[[Hello]]\n<Root> after the example.'],
    ['attributed code inside list', '* text\n\n  ``\n  code\n  ``\n  {id=my-code}'],
    ['table', '|| A\n|| B\n\n| one\n| two'],
    ['line breaks', 'one\ntwo\n\n\\br[]three\\br[]\\br[]four'],
    ['paragraph arguments', '\\P[Hello]{id=paragraph}'],
    ['links', '\\a[https://example.com/a_b?q=x][A \\b[label]]'],
    ['unlabelled link punctuation', '\\a[https://example.com]. Followed by punctuation.'],
    ['image', '\\Image[https://example.com/a.png][Title]\n{description=First \\b[bold].\n\nSecond paragraph.}'],
    ['inline image', 'Before \\image[https://example.com/a.png] after.'],
    ['video', '\\Video[https://example.com/a.mp4]{title=My video}'],
    ['comments', '\\Comment[[comment * with markup]]\n\nText \\comment[[inline]] end.'],
    ['passthrough', '\\Passthrough[[<div>Hello</div>]]'],
    ['headers and references', '= Root\n\n<child> and \\x[child][label].\n\n== Child\n{id=child}'],
    ['scope', '= Root\n{scope}\n\n== Child\n\n<Child>'],
    ['parent', '= Root\n\n= Child\n{parent=Root}'],
    ['synonym', '= Root\n\n= Alias\n{synonym}'],
    ['repeated arguments', '= Root\n{title2=One}\n{title2=Two}'],
    ['example', '\\OurBigBookExample[[Hello \\b[world].]]'],
    ...['    indented text', 'trailing spaces  ', '1. not a list', '1) not a list',
      '---', '# not a header', 'www.example.com', 'a@example.com',
      'literal &amp; and &#10;', 'http://example.com', '*literal* _underscores_ $dollars$',
    ].map(text => [`literal text ${JSON.stringify(text)}`, `\\P[[${text}]]`]),
  ]) {
    it(`editable Markdown AST round trip: ${name}`, async function () {
      const original = {}, exported = {}, reparsed = {}
      const options = { body_only: true }
      const html = await ourbigbook.convert(source, options, original)
      assert.deepStrictEqual(original.errors, [])
      const markdown = await ourbigbook.convert(source, { ...options, output_format: ourbigbook.OUTPUT_FORMAT_MARKDOWN }, exported) || ''
      assert.deepStrictEqual(exported.errors, [])
      const roundTripHtml = await ourbigbook.convert(await markdownToOurbigbook(markdown), options, reparsed)
      assert.deepStrictEqual(reparsed.errors, [], markdown)
      assert.deepStrictEqual(sourceAst(reparsed.ast), sourceAst(original.ast), markdown)
      assert.strictEqual(roundTripHtml, html, markdown)
    })
  }

  it('editable Markdown AST round trip: cross-file includes', async function () {
    const files = { index: '= Home\n\n\\Include[child]\n', child: '= Child\n\nA \\b[child].\n\n== Grandchild\n' }
    const markdown = {}
    for (const [name, source] of Object.entries(files)) {
      const extra = {}
      markdown[name] = await ourbigbook.convert(source, {
        input_path: `${name}.bigb`, output_format: ourbigbook.OUTPUT_FORMAT_MARKDOWN,
        embed_includes: true, read_include: href => [`${href}.bigb`, files[href]],
      }, extra)
      assert.deepStrictEqual(extra.errors, [])
    }
    assert(markdown.index.includes('\\Include[child]'))
    assert(!markdown.index.includes('Grandchild'))
    const original = {}, reparsed = {}
    await ourbigbook.convert(files.index, {
      input_path: 'index.bigb', embed_includes: true,
      read_include: href => [`${href}.bigb`, files[href]],
    }, original)
    await ourbigbook.convert(await markdownToOurbigbook(markdown.index), {
      input_path: 'index.md', embed_includes: true,
      read_include: href => [`${href}.md`, markdown[href]],
    }, reparsed)
    assert.deepStrictEqual(original.errors, [])
    assert.deepStrictEqual(reparsed.errors, [])
    assert.deepStrictEqual(sourceAst(reparsed.ast), sourceAst(original.ast))
  })

  it('uses GitHub repository landing page Markdown byte limit', function () {
    assert.strictEqual(ourbigbook.GITHUB_MARKDOWN_MAX_BYTES, 512 * 1024)
  })

  it('sets the generalized out_ext template variable from the output format', function () {
    for (const [outputFormat, outExt] of [
      [ourbigbook.OUTPUT_FORMAT_HTML, '.html'],
      [ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN, '.md'],
      [ourbigbook.OUTPUT_FORMAT_ASCIIDOC, '.adoc'],
    ]) {
      assert.strictEqual(
        ourbigbook.convertInitOptions({ output_format: outputFormat }).template_vars.out_ext,
        outExt
      )
    }
    assert.strictEqual(
      ourbigbook.convertInitOptions({
        htmlXExtension: false,
        output_format: ourbigbook.OUTPUT_FORMAT_HTML,
      }).template_vars.out_ext,
      ''
    )
  })

  it('converts Markdown to canonical OurBigBook source with Marked', async function () {
    assert.strictEqual(
      await markdownToOurbigbook('# Hello\n\nText with **bold**, *italic*, [link](https://example.com), and `code`.\n\n- one\n- two\n'),
      `= Hello

Text with \\b[bold], \\i[italic], \\a[https://example.com][link], and \\c[code].

\\Ul[
\\L[
one
]
\\L[
two
]
]
`
    )
  })

  it('Markdown preserves native paragraph boundaries around embedded blocks', async function () {
    for (const separator of ['\n', '\n\n']) {
      for (const [bigbBlock, markdownBlock] of [
        ['``\ncode\n``', '```\ncode\n```'],
        ['\\Q[quote]', '\\Q[quote]'],
        ['\\Ul[\\L[item]]', '\\Ul[\\L[item]]'],
        ['\\Table[\\Tr[\\Td[cell]]]', '\\Table[\\Tr[\\Td[cell]]]'],
      ]) {
        const bigb = `Before:${separator}${bigbBlock}${separator}after.`
        const markdown = `Before:${separator}${markdownBlock}${separator}after.`
        const extra = {}
        const html = await ourbigbook.convert(await markdownToOurbigbook(markdown), { body_only: true }, extra)
        assert.deepStrictEqual(extra.errors, [])
        assert.strictEqual(html, await ourbigbook.convert(bigb, { body_only: true }), markdown)
      }
    }
    assert.strictEqual(await markdownToOurbigbook('one\ntwo'), 'one\ntwo\n')
    for (const markdown of ['one  \ntwo', 'one\\\ntwo']) {
      const extra = {}
      const html = await ourbigbook.convert(await markdownToOurbigbook(markdown), { body_only: true }, extra)
      assert.deepStrictEqual(extra.errors, [])
      assert.strictEqual(html, await ourbigbook.convert('one\\br[]two', { body_only: true }))
    }
  })

  it('Markdown macros share positional, named, nested and literal argument syntax', async function () {
    for (const macro of [
      '\\b[my bold]',
      '\\a[https://example.com][label]{id=my-link}',
      '\\Image[https://example.com/image.svg][Caption]\n{height=20}\n{border}',
      '\\H[1][Title]{title2=first}{title2=second}',
      '\\Q[\nFirst \\b[bold].\n\nSecond paragraph.\n]',
      '\\C[[brackets [x] and \\b[not bold]\n]]',
      '\\Image[https://example.com/image.svg]{{title=literal {braces}\n}}',
      '\\b[escaped \\] bracket and \\{ brace]',
      '\\b[🙂 Unicode]',
      `\\b[${'🙂'.repeat(300)}]`,
      '\\arbitrary[arg]{named=value}{flag}',
    ]) {
      assert.strictEqual(await markdownToOurbigbook(macro), macro + '\n')
    }
    assert.strictEqual(await markdownToOurbigbook('\\b[outer \\i[inner] and **bold**]'), '\\b[outer \\i[inner] and \\b[bold]]\n')
    assert.strictEqual(await markdownToOurbigbook('Before \\b[🙂] after.'), 'Before \\b[🙂] after.\n')
    assert.strictEqual(await markdownToOurbigbook('**before \\c[[**]] after**'), '\\b[before \\c[[**]] after]\n')
    const multiline = 'Before \\Q[first\n\nsecond] after.'
    assert.strictEqual(await markdownToOurbigbook(multiline), multiline + '\n')
    for (const length of [249, 250, 251, 252, 253, 254, 255, 256]) {
      const macro = `\\b[${'x'.repeat(length)}]\n{id=boundary}`
      assert.strictEqual(await markdownToOurbigbook(macro), macro + '\n')
    }
  })

  it('Markdown macros render inside headings, links and lists', async function () {
    const source = '# A \\i[title]\n\nText \\b[bold]{id=bold}.\n\n[\\i[label]](https://example.com)\n\n- \\b[item]\n\n\\Q[\nA quote.\n\nAnother paragraph.\n]\n'
    const extra = {}
    const html = await ourbigbook.convert(await markdownToOurbigbook(source), { input_path: 'index.bigb' }, extra)
    assert.deepStrictEqual(extra.errors, [])
    for (const xpath of ['//x:h1//x:i[text()="title"]', '//x:b[text()="bold"]', '//x:a[@href="https://example.com"]/x:i', '//x:li//x:b[text()="item"]', '//x:blockquote']) {
      assert_xpath(xpath, html)
    }
  })

  it('Markdown wikilinks have native magic cross-reference semantics', async function () {
    const markdown = '# Root\n\n## Fundamental theorem of calculus\n\n' +
      '[[fundamental theorem of calculus]] and [[fundamental theorem of calculus|my text]].\n'
    const native = '= Root\n\n== Fundamental theorem of calculus\n\n' +
      '<fundamental theorem of calculus> and <fundamental theorem of calculus>[my text].\n'
    const options = { input_path: 'index.bigb' }
    const extra = {}
    const html = await ourbigbook.convert(await markdownToOurbigbook(markdown), options, extra)
    assert.deepStrictEqual(extra.errors, [])
    assert.strictEqual(html, await ourbigbook.convert(native, options))
    assert_xpath('//x:a[@href="#fundamental-theorem-of-calculus" and text()="my text"]', html)
  })

  it('Markdown wikilinks support nested Markdown and keep literal syntax literal', async function () {
    assert.strictEqual(await markdownToOurbigbook('[[my id|my **text**]]'), '\\x[my id][my \\b[text]]{magic}\n')
    assert.strictEqual(await markdownToOurbigbook('**before [[my id|my *text*]] after**'), '\\b[before \\x[my id][my \\i[text]]{magic} after]\n')
    assert.strictEqual(await markdownToOurbigbook('\\b[See [[my id]]]'), '\\b[See \\x[my id]{magic}]\n')
    assert.strictEqual(await markdownToOurbigbook('[[my id]]{full}'), '\\x[my id]{magic}{full}\n')
    assert.strictEqual(await markdownToOurbigbook('\\[[literal]]'), '\\[\\[literal\\]\\]\n')
    for (const source of ['`[[literal]]`', '```\n[[literal]]\n```', '\\C[[[\n[[literal]]\n]]]']) {
      const extra = {}
      const html = await ourbigbook.convert(await markdownToOurbigbook(source), {}, extra)
      assert.deepStrictEqual(extra.errors, [])
      assert_xpath('//x:code[contains(., "[[literal]]")]', html)
    }
    const extra = {}
    await ourbigbook.convert(await markdownToOurbigbook('[[missing target]]'), {}, extra)
    assert(extra.errors.some(error => error.message.includes('missing target') || error.message.includes('missing-target')))
  })

  it('Markdown constructs accept trailing native named arguments', async function () {
    const source = '# Not index md\n\n# OurBigBook Markdown extensions\n{parent=Not index md}\n\n' +
      '![](https://example.com/image.png)\n{description=My **nice** [image](https://example.com).}{border}\n\n' +
      '**bold**{id=bold-id} and *italic*{id=italic-id} and [link](https://example.com){id=link-id} and `code`{id=code-id}.\n\n' +
      '> Quote\n{description=My *quote*}\n\n' +
      '```\nraw {id=not-an-argument}\n```\n{description=My **code**}\n\n' +
      '- First\n- Second\n{id=my-list}\n\n' +
      '| A | B |\n| - | - |\n| C | D |\n{id=my-table}\n\n' +
      '---\n{id=my-line}\n'
    const extra = {}
    const html = await ourbigbook.convert(await markdownToOurbigbook(source), { input_path: 'not-index-md.bigb' }, extra)
    assert.deepStrictEqual(extra.errors, [])
    for (const xpath of [
      '//x:img[@src="https://example.com/image.png"]',
      '//x:figcaption//x:b[text()="nice"]',
      '//x:figcaption//x:a[@href="https://example.com" and text()="image"]',
      '//*[@id="bold-id"]', '//*[@id="italic-id"]', '//*[@id="link-id"]', '//*[@id="code-id"]',
      '//*[@id="my-list"]', '//*[@id="my-table"]',
      '//x:code[contains(., "raw {id=not-an-argument}")]',
    ]) assert_xpath(xpath, html)
    assert((await markdownToOurbigbook(source)).includes('\\Hr{id=my-line}'))
  })

  it('Markdown argument suffixes preserve literal braces and normal validation', async function () {
    assert.strictEqual(await markdownToOurbigbook('# Heading{id=heading}'), '= Heading\n{id=heading}\n')
    assert.strictEqual(await markdownToOurbigbook('**bold**\\{id=literal}'), '\\b[bold]\\{id=literal\\}\n')
    assert.strictEqual(await markdownToOurbigbook('text {id=literal}'), 'text \\{id=literal\\}\n')
    assert.strictEqual(await markdownToOurbigbook('**bold**\n\n{id=literal}'), '\\b[bold]\n\n\\{id=literal\\}\n')
    assert.strictEqual(await markdownToOurbigbook('![](image.png){{description=literal **bold**}}'), '\\Image[image.png]{{description=literal **bold**}}\n')
    for (const source of ['**bold**{noSuchArgument=value}', '# Heading\n{noSuchArgument=value}']) {
      const extra = {}
      await ourbigbook.convert(await markdownToOurbigbook(source), { input_path: 'index.bigb' }, extra)
      assert(extra.errors.length, source)
    }
  })

  it('Markdown macros recursively render positional and named argument content', async function () {
    const source = `# Input

\\Q[Hello **world**! \\i[nested [link](http://example.com)]]
{description=My nice quote. Markdown [link to example](http://example.com) site.}

\\b[\\i[Reference [example][target]]]

\\Q[
- *first*
- **second** with \\b[more *nesting*]

Another paragraph with \`code [brackets]\`.
]

\\Q[[literal **bold** [link](http://example.com)]]
{{description=literal *description*}}

[target]: https://example.org
`
    const extra = {}
    const html = await ourbigbook.convert(await markdownToOurbigbook(source), { input_path: 'index.bigb' }, extra)
    assert.deepStrictEqual(extra.errors, [])
    for (const xpath of [
      '//x:blockquote//x:b[text()="world"]',
      '//x:blockquote//x:i/x:a[@href="http://example.com" and text()="link"]',
      '//x:a[@href="http://example.com" and text()="link to example"]',
      '//x:blockquote//x:li//x:i[text()="first"]',
      '//x:blockquote//x:b/x:i[text()="nesting"]',
      '//x:blockquote//x:code[text()="code [brackets]"]',
      '//x:b/x:i/x:a[@href="https://example.org" and text()="example"]',
    ]) assert_xpath(xpath, html)
    assert(html.includes('literal **bold** [link](http://example.com)'))
    assert(html.includes('literal *description*'))
  })

  it('Markdown macros preserve code and escaped backslashes', async function () {
    const extra = {}
    const source = '# Input\n\n`\\b[code]`\n\n```\n\\i[fenced]\n```\n\n\\\\b[escaped]\n\n**before `\\b[` after**\n'
    const html = await ourbigbook.convert(await markdownToOurbigbook(source), { input_path: 'index.bigb' }, extra)
    assert.deepStrictEqual(extra.errors, [])
    assert_xpath('//x:code[contains(., "\\b[code]")]', html)
    assert_xpath('//x:code[contains(., "\\i[fenced]")]', html)
    assert(!html.includes('<b>escaped</b>'))
    assert(html.includes('\\b[escaped]'))
    assert_xpath('//x:b/x:code[text()="\\b["]', html)
  })

  it('Markdown macros report normal macro validation errors', async function () {
    for (const source of ['\\NoSuchMacro[hello]', '\\b[unterminated', '\\b[text]{noSuchArgument=value}']) {
      const extra = {}
      await ourbigbook.convert(await markdownToOurbigbook(source), { input_path: 'index.bigb' }, extra)
      assert(extra.errors.length, source)
    }
  })

  it('feeds representative GFM blocks through the normal AST pipeline', async function () {
    const bigb = await markdownToOurbigbook(`# Input

1. first
2. second

> quoted

![Alt](image.png)

| A | B |
|---|---|
| 1 | 2 |
`)
    assert(bigb.includes('\\Ol['))
    assert(bigb.includes('\\Q['))
    assert(bigb.includes('\\Image[image.png][Alt]'))
    assert(bigb.includes('\\Table['))
    const extraReturns = {}
    await ourbigbook.convert(bigb, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_HTML,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
  })

  it('renders the same AST as Markdown and AsciiDoc', async function () {
    const input = `= Hello

Text with \\b[bold], \\i[italic], and \\a[https://example.com][link].

* one
* two
`
    const markdownExtraReturns = {}
    const markdown = await ourbigbook.convert(input, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, markdownExtraReturns)
    assert.deepStrictEqual(markdownExtraReturns.errors, [])
    assert.strictEqual(markdown, `# Hello

Text with **bold**, _italic_, and [link](https://example.com).

- one
- two
`)

    const asciidocExtraReturns = {}
    const asciidoc = await ourbigbook.convert(input, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_ASCIIDOC,
    }, asciidocExtraReturns)
    assert.deepStrictEqual(asciidocExtraReturns.errors, [])
    assert.strictEqual(asciidoc, `= Hello
:toc: macro

Text with *bold*, _italic_, and https://example.com[link].

* one
* two
`)
  })

  it('preserves paragraph-adjacent Markdown code blocks with single newlines', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Input

Before:
\`\`
code
\`\`
after.
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert.strictEqual(markdown, `# Input

Before:
\`\`\`
code
\`\`\`
after.
`)
  })

  it('uses the target header title and resolved ID for Markdown cross-references', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

== paragraphs, links, code, math

Reference to a header: <paragraphs, links, code, math>.

Same reference: \\x[paragraphs-links-code-math].
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert.strictEqual(markdown, `# Home

**Table of contents**

- [paragraphs, links, code, math](#paragraphs-links-code-math)

## paragraphs, links, code, math

↑ **Parent:** [Home]()

Reference to a header: [paragraphs, links, code, math](#paragraphs-links-code-math).

Same reference: [paragraphs, links, code, math](#paragraphs-links-code-math).
`)
  })

  it('renders topic links as OurBigBook Web topic URLs', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

\\Q[In #mathematics I really like the <#fundamental theorem of calculus>.]
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert.strictEqual(markdown, `# Home

> In [mathematics](https://ourbigbook.com/-/topic/mathematics) I really like the [fundamental theorem of calculus](https://ourbigbook.com/-/topic/fundamental-theorem-of-calculus).
`)
  })

  it('renders inflected links, media captions, descriptions, and video sources', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home
{c}

\\Video[https://youtu.be/first]{title=Introduction}

\\b[Notable features]:
\\Ol[
* \\b[<topics>]: details.

  \\Image[topic.png]{title=The <topics> feature}{description=Live demo: <#derivative>.}{external}

  \\Video[https://youtu.be/second]{title=<topics> demo}
]

== Topic
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert(markdown.includes('**Notable features**:\n1. **[topics](#topic)**: details.'))
    assert(markdown.includes('\n\n   <a id="image-the-topics-feature"></a>\n   ![](topic.png)\n\n   **[Figure 1](#image-the-topics-feature). The topics feature**. Live demo: [derivative](https://ourbigbook.com/-/topic/derivative).'))
    assert(markdown.includes('\n\n   <a id="video-topics-demo"></a>\n   **[Video 2](#video-topics-demo). topics demo.** [Source](https://youtu.be/second).'))
    assert(!markdown.includes('\n   \n'))
  })

  it('renders nested caption lists and ends multiline captions with a horizontal rule', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

\\Image[image.png]
{title=Multiline}
{external}
{description=
For example:
* one
* two
then after.
}

\\Image[single-line.png]{title=Single line}{description=Short.}{external}
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert(markdown.includes(`**[Figure 1](#image-multiline). Multiline**. For example:
- one
- two

then after.

---`))
    assert(markdown.includes('**[Figure 2](#image-single-line). Single line**. Short.'))
    assert.strictEqual((markdown.match(/^---$/gm) || []).length, 1)
  })

  it('includes header disambiguation in Markdown headings and TOC labels', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

== \\c[--web-nested-set]
{disambiguate=option}
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert(markdown.includes('- [`--web-nested-set` (option)](#web-nested-set-option)'))
    assert(markdown.includes('<h2 id="web-nested-set-option"><code>--web-nested-set</code> (option)</h2>'))
  })

  it('uses HTML headings only for mismatched IDs and previews image file headers', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

== Ordinary

== Custom
{id=custom-id}

== picture.png
{file}
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert(!markdown.includes('<a id="ordinary"></a>'))
    assert(markdown.includes('## Ordinary'))
    assert(markdown.includes('<h2 id="custom-id">Custom</h2>'))
    assert(markdown.includes('<h2 id="-/file/picture.png">picture.png</h2>\n\n↑ **Parent:** [Home]()\n\n![picture.png](-/raw/picture.png)'))
  })

  it('starts fenced code on a new line after list-item text', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

\\Ul[
* text:
  \`\`
  code
  \`\`
]
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert(markdown.includes('- text:\n  ```\n  code\n  ```'))
    assert(!markdown.includes('text:```'))
  })

  it('adds Markdown anchors to identified non-header blocks', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

\\C[[code]]
{id=custom-code}
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert(markdown.includes('<a id="custom-code"></a>\n```\ncode\n```'))
  })

  it('flattens links inside Markdown TOC labels', async function () {
    const extraReturns = {}
    const markdown = await ourbigbook.convert(`= Home

== https://example.com
{file}
`, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [])
    assert(markdown.includes('- [https://example.com](#-/file/https://example.com)'))
    assert(!markdown.includes('[[https://example.com](https://example.com)]'))
  })

  it('downgrades headings deeper than h6 to h6', async function () {
    const input = Array.from(
      { length: 8 },
      (_, index) => `${'='.repeat(index + 1)} H${index + 1}\n`
    ).join('\n')
    for (const [outputFormat, marker] of [
      [ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN, '#'],
      [ourbigbook.OUTPUT_FORMAT_ASCIIDOC, '='],
    ]) {
      const extraReturns = {}
      const output = await ourbigbook.convert(input, {
        input_path: 'index.bigb',
        output_format: outputFormat,
      }, extraReturns)
      assert.deepStrictEqual(extraReturns.errors, [])
      assert(output.includes(`${marker.repeat(6)} H6`))
      assert(output.includes(`${marker.repeat(6)} H7`))
      assert(output.includes(`${marker.repeat(6)} H8`))
      assert(!output.includes(marker.repeat(7)))
    }
  })

  it('adds a literal Markdown TOC and the AsciiDoc built-in TOC attribute', async function () {
    const input = `= Home

= Home alias
{synonym}

Introduction.

== One

=== Two with <one>

== Three
`
    const markdownExtraReturns = {}
    const markdown = await ourbigbook.convert(input, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN,
    }, markdownExtraReturns)
    assert.deepStrictEqual(markdownExtraReturns.errors, [])
    assert.strictEqual(markdown, `# Home

Introduction.

**Table of contents**

- [One](#one)
  - [Two with one](#two-with-one)
- [Three](#three)

## One

↑ **Parent:** [Home]()

### Two with [one](#one)

↑ **Parent:** [One](#one)

## Three

↑ **Parent:** [Home]()
`)

    const asciidocExtraReturns = {}
    const asciidoc = await ourbigbook.convert(input, {
      input_path: 'index.bigb',
      output_format: ourbigbook.OUTPUT_FORMAT_ASCIIDOC,
    }, asciidocExtraReturns)
    assert.deepStrictEqual(asciidocExtraReturns.errors, [])
    assert.strictEqual(asciidoc, `= Home
:toc: macro

Introduction.

toc::[]

== One

=== Two with <<one,one>>

== Three
`)
  })
})

// Common default convert options for the tests.
const convert_opts = {
  add_test_instrumentation: true,
  body_only: true,
  split_headers: false,

  // Can help when debugging failures.
  log: {
    //'ast-inside': true,
    //'ast-inside-simple': true,
    //parse: true,
    //'split-headers': true,
    //'tokens-inside': true,
    //tokenize': true,
  }
};

// assert_lib helper for Ast tests.
function assert_lib_ast(
  description,
  stdin,
  assert_ast,
  options={}
) {
  markdownRoundTripFixtures.push([description, stdin])
  options = Object.assign({}, options)
  options.stdin = stdin
  options.assert_ast = assert_ast
  return assert_lib(description, options)
}

/** THE ASSERT EVERYTHING ENTRYPOINT for library based tests.
 *
 * For full CLI tests, use assert_cli instead.
 *
 * assert_lib uses very minimal mocking, so tests are highly meaningful.
 *
 * Its interface is highly compatible with assert_cli, in many cases you can just
 * switch between the two freely by just converting assert_cli 'args' to the corresponding
 *
 * and assert_lib generally preferred
 * as it runs considerably faster.
 */
function assert_lib(
  description,
  options={}
) {
  it('lib: ' + description, async function () {
    options = Object.assign({}, options);
    if (!('assert_ast' in options)) {
      // Assert that this given Ast subset is present in the output.
      // Only considers the content argument of the toplevel node for convenience.
      options.assert_ast = undefined;
    }
    if (!('assert_check_db_errors' in options)) {
      // TODO would be better to assert the precise lines of errors, but lazy to implement now.
      options.assert_check_db_errors = 0
    }
    if (!('assert_xpath_stdout' in options)) {
      // Like assert_xpath, but for the input coming from options.stdin.
      // This is analogous to stdout output on the CLI.
      options.assert_xpath_stdout = [];
    }
    if (!('assert_not_exists' in options)) {
      options.assert_not_exists = [];
    }
    if (!('assert_not_xpath_stdout' in options)) {
      options.assert_not_xpath_stdout = [];
    }
    if (!('assert_xpath' in options)) {
      // Assert xpath on other outputs besides the main output.
      // These can come either from split headers, from from separate
      // files via convert_before.
      options.assert_xpath = {};
    }
    if (!('assert_not_xpath' in options)) {
      // Like assert_xpath but assert it does not match.
      options.assert_not_xpath = {};
    }
    //if (!('assert_bigb_stdout' in options)) {
    //  options.assert_bigb_stdout = undefined;
    //}
    if (!('assert_bigb' in options)) {
      // Assert that bigb output of each file exactly matches a given string.
      options.assert_bigb = {};
    }
    if (!('convert_before' in options)) {
      // List of strings. Convert files at these paths from default_file_reader
      // before the main conversion to build up the cross-file reference database.
      // There can be no errors in these conversions, there is no way to check for them.
      options.convert_before = [];
    }
    if (!('convert_before_norender' in options)) {
      // Same as convert_before but without render. check_db is done after this step.
      options.convert_before_norender = [];
    }
    if (!('convert_dir' in options)) {
      // Convert all OurBigBook input files in the directory as in `ourbigbook .` from the CLI.
      // First do an extract IDs pass, and then a render pass just like for the CLI.
      // This option overrides both convert_before and convert_before_norender.
      // You generally just want to use this option always.
      options.convert_dir = false;
    }
    if (!('convert_opts' in options)) {
      // Extra convert options on top of the default ones
      // to be passed to ourbigbook.convert.
      options.convert_opts = {};
    }
    if (!('filesystem' in options)) {
      // Passed to ourbigbook.convert.
      options.filesystem = default_filesystem;
    }
    if (!('has_error' in options)) {
      // Has error somewhere, but our precise error line/column assertions
      // are failing, and we are lazy to fix them right now. But still it is better
      // to know that it does not blow up with an exception, and has at least.
      // one error message.
      options.has_error = false;
    }
    if (!('stdin' in options)) {
      // A string to be converted directly. Input can also be provided via filesystem:
      // through our mock filesystem. This option is somewhat analogous to stdin input on CLI.
      // This is the preferred approach for when the filename doesn't matter to the test.
      options.stdin = undefined
    }
    if (!('invalid_title_titles' in options)) {
      options.invalid_title_titles = []
    }
    if (!('path_sep' in options.convert_opts)) {
      options.convert_opts.path_sep = PATH_SEP;
    }
    if (!('postConvert' in options)) {
      // Custom arbitrary asserts that run after all conversions.
      // These can be used for example to check the database status.
      options.postConvert = undefined
    }
    if (!('read_include' in options.convert_opts)) {
      options.convert_opts.read_include = read_include({
        exists: (inpath) => inpath in options.filesystem,
        read: (inpath) => options.filesystem[inpath],
        path_sep: PATH_SEP,
      })
    }
    options.convert_opts.getAFileTypes = (paths) => {
      const ret = {}
      for (const path of paths) {
        if (path in filesystem_dirs) {
          ret[path] = ourbigbook.FILE_TYPE_DIRECTORY
        } else {
          ret[path] = ourbigbook.FILE_TYPE_FILE
        }
      }
      return ret
    }
    options.convert_opts.fs_exists_sync = (my_path) => {
      return options.filesystem.hasOwnProperty(my_path) || filesystem_dirs.hasOwnProperty(my_path)
    }
    options.convert_opts.read_file = (readpath, context) => {
      return options.filesystem[readpath]
    }
    let filesystem = options.filesystem
    const filesystem_dirs = {'': {}}
    for (f in filesystem) {
      do {
        f = path.dirname(f)
        if (f === '.')
          break
        filesystem_dirs[f] = {}
      } while (true)
    }

    // Add directory to filesystem so that exist checks won't blow up.
    for (let p in filesystem) {
      do {
        p = path.dirname(p)
        filesystem[p] = undefined
      } while (p !== '.')
    }

    let ourbigbookJson
    const ourbigbookJsonString = filesystem[ourbigbook.OURBIGBOOK_JSON_BASENAME]
    if (ourbigbookJsonString) {
      ourbigbookJson = JSON.parse(ourbigbookJsonString)
    } else {
      ourbigbookJson = {}
    }
    let convertOptions = options.convert_opts
    if (convertOptions.ourbigbook_json) {
      ourbigbookJson = lodash.merge(convertOptions.ourbigbook_json, ourbigbookJson)
    }
    convertOptions.ourbigbook_json = ourbigbookJson
    convertOptions = ourbigbook.convertInitOptions(convertOptions)
    ourbigbookJson = convertOptions.ourbigbook_json
    if (options.stdin !== undefined) {
      if (!('input_path_noext' in options) && options.convert_opts.split_headers) {
        options.input_path_noext = ourbigbook.INDEX_BASENAME_NOEXT;
      }
      const main_input_path = options.input_path_noext + '.' + ourbigbook.OURBIGBOOK_EXT
      assert(!(main_input_path in options.filesystem))
      filesystem = Object.assign({}, filesystem)
      filesystem[main_input_path] = options.stdin
    }
    let convert_before, convert_before_norender
    if (options.convert_dir) {
      convert_before_norender = Object.keys(filesystem).filter((inpath) => path.parse(inpath).ext === '.' + ourbigbook.OURBIGBOOK_EXT)
      convert_before = convert_before_norender
    } else {
      convert_before_norender = options.convert_before_norender
      convert_before = options.convert_before
    }
    convert_before_norender = [...convert_before_norender, ...convert_before]

    // Convenience parameter that sets both input_path_noext and toplevel_id.
    // options.input_path_noext
    if (!('toplevel' in options)) {
      options.toplevel = false;
    }
    const new_convert_opts = Object.assign({}, convert_opts);
    Object.assign(new_convert_opts, options.convert_opts);
    if (options.toplevel) {
      new_convert_opts.body_only = false;
    }
    if (Object.keys(options.assert_bigb).length || 'assert_bigb_stdout' in options) {
      new_convert_opts.output_format = ourbigbook.OUTPUT_FORMAT_OURBIGBOOK
    }

    // SqlDbProvider with in-memory database.
    const sequelize = await ourbigbook_nodejs_webpack_safe.createSequelize({
        storage: ourbigbook_nodejs_webpack_safe.SQLITE_MAGIC_MEMORY_NAME,
        logging: false,
      },
      { force: true },
    )
    let exception
    try {
      const db_provider = new ourbigbook_nodejs_webpack_safe.SqlDbProvider(sequelize);
      new_convert_opts.db_provider = db_provider
      const rendered_outputs = {}
      async function convert(input_path, render) {
        //console.error({input_path});
        const extra_returns = {};
        assert(input_path in filesystem)
        const input_string = filesystem[input_path];
        const dependency_convert_opts = Object.assign({}, new_convert_opts);
        dependency_convert_opts.input_path = input_path;
        dependency_convert_opts.toplevel_id = path.parse(input_path).name;
        dependency_convert_opts.render = render;
        await ourbigbook.convert(input_string, dependency_convert_opts, extra_returns);
        Object.assign(rendered_outputs, extra_returns.rendered_outputs)
        if (extra_returns.errors.length !== 0) {
          console.error(extra_returns.errors.join('\n'));
          assert.strictEqual(extra_returns.errors.length, 0)
        }
        await ourbigbook_nodejs_webpack_safe.update_database_after_convert({
          extra_returns,
          db_provider,
          is_render_after_extract: render && convert_before_norender_set.has(input_path),
          sequelize,
          path: input_path,
          render,
        })
      }
      const convert_before_norender_set = new Set(convert_before_norender)
      for (const input_path of convert_before_norender) {
        await convert(input_path, false)
      }
      const check_db_error_messages = await ourbigbook_nodejs_webpack_safe.check_db(
        sequelize,
        undefined,
        {
          ref_prefix: new_convert_opts.ref_prefix,
          options: convertOptions,
          filterFilesThatDontExist: (aRefs) => aRefs.filter(
            aRef => !(aRef.to in filesystem))
        }
      )
      // TODO create a way to check location of these errors. This would require returning ErrorMessage objects
      // and not strings from check_db. Easy, but some other day.
      assert.strictEqual(check_db_error_messages.length, options.assert_check_db_errors, check_db_error_messages.join('\n'))
      for (const input_path of convert_before) {
        await convert(input_path, true)
      }
      const extra_returns = {};
      if (options.stdin === undefined) {
        if (options.input_path_noext !== undefined) throw new Error('input_string === undefined && input_path_noext !== undefined')
        if (options.assert_xpath_stdout.length) throw new Error('input_string === undefined && options.assert_xpath_stdout !== []')
        if (options.assert_not_xpath_stdout.length) throw new Error('input_string === undefined && options.assert_not_xpath_stdout !== []')
      } else {
        if (options.input_path_noext !== undefined) {
          new_convert_opts.input_path = options.input_path_noext + '.' + ourbigbook.OURBIGBOOK_EXT;
          new_convert_opts.toplevel_id = options.input_path_noext;
        }
        const output = await ourbigbook.convert(options.stdin, new_convert_opts, extra_returns);
        Object.assign(rendered_outputs, extra_returns.rendered_outputs)
        if (new_convert_opts.input_path !== undefined) {
          await ourbigbook_nodejs_webpack_safe.update_database_after_convert({
            extra_returns,
            db_provider,
            sequelize,
            path: new_convert_opts.input_path,
            render: true,
          })
        }

        // Post conversion checks.
        const has_subset_extra_returns = { fail_reason: '' };
        let is_subset;
        let content;
        let content_array;
        if (options.assert_ast === undefined) {
          is_subset = true;
        } else {
          if (options.toplevel) {
            content = extra_returns.ast;
            content_array = [content]
            is_subset = ast_has_subset(content, options.assert_ast, has_subset_extra_returns);
          } else {
            content = extra_returns.ast.args.content;
            content_array = content
            is_subset = ast_arg_has_subset(content, options.assert_ast, has_subset_extra_returns);
          }
        }
        const expect_error_precise =
          options.error_line !== undefined ||
          options.error_column !== undefined ||
          options.error_path !== undefined ||
          options.error_message !== undefined;
        const expect_error = expect_error_precise || options.has_error;
        if (
          !is_subset ||
          (
            !expect_error &&
            extra_returns.errors.length !== 0
          )
        ) {
          // Too verbose to show by default.
          //console.error('tokens:');
          //console.error(JSON.stringify(extra_returns.tokens, null, 2));
          //console.error();
          //console.error('ast output:');
          //console.error(JSON.stringify(content, null, 2));
          //console.error();
          if (options.assert_ast !== undefined) {
            console.error('ast output toString:');
            console.error(content_array.map(c => c.toString()).join('\n'));
            console.error();
            console.error('ast expect:');
            console.error(JSON.stringify(options.assert_ast, null, 2));
            console.error();
            console.error('errors:');
          }
          for (const error of extra_returns.errors) {
            console.error(error);
          }
          if (!is_subset) {
            console.error('failure reason:');
            console.error(has_subset_extra_returns.fail_reason);
            console.error();
          }
          for (const error of extra_returns.errors) {
            console.error(error.toString());
          }
          console.error('input ' + util.inspect(options.stdin));
          assert.strictEqual(extra_returns.errors.length, 0);
          assert.ok(is_subset);
        }
        if (options.assert_bigb_stdout) {
          assert.strictEqual(output, options.assert_bigb_stdout);
        }
        if (expect_error) {
          assert.ok(extra_returns.errors.length > 0);
          const error = extra_returns.errors[0];
          if (expect_error_precise) {
            assert.deepStrictEqual(
              error.source_location,
              new ourbigbook.SourceLocation(
                options.error_line,
                options.error_column,
                options.error_path
              )
            )
            if (options.error_message) {
              assert.strictEqual(error.message, options.error_message)
            }
          }
        }
        for (const xpath_expr of options.assert_xpath_stdout) {
          assert_xpath(xpath_expr, output);
        }
        for (const xpath_expr of options.assert_not_xpath_stdout) {
          assert_xpath(xpath_expr, output, { count: 0 });
        }
      }
      for (const key in options.assert_bigb) {
        assert.strictEqual(rendered_outputs[key].full, options.assert_bigb[key], `bigb output different than expected for "${key}"`);
      }
      for (const key in options.assert_xpath) {
        const output = rendered_outputs[key];
        assert.notStrictEqual(output, undefined, `missing output path "${key}", existing: ${Object.keys(rendered_outputs)}`);
        for (const xpath_expr of options.assert_xpath[key]) {
          assert_xpath(xpath_expr, output.full, { message: key, stdout: false });
        }
      }
      for (const key in options.assert_not_xpath) {
        const output = rendered_outputs[key];
        assert.notStrictEqual(output, undefined);
        for (const xpath_expr of options.assert_not_xpath[key]) {
          assert_xpath(xpath_expr, output.full, {
            count: 0,
            message: key,
            stdout: false,
          });
        }
      }
      for (const key of options.assert_not_exists) {
        assert.ok(!(key in rendered_outputs))
      }
      if (options.postConvert) {
        await options.postConvert({
          convertOpts: new_convert_opts,
          sequelize,
        })
      }
    } catch(e) {
      exception = e
    }
    await ourbigbook_nodejs_webpack_safe.destroy_sequelize(sequelize)
    if (exception) {
      throw exception
    }
  })
}

/** Similar to assert_lib, but allow input not coming from files, analogous to stdin. */
function assert_lib_stdin(description, input, options) {
  assert_lib_ast(description, input, undefined, options)
}

function assert_db_checks(actual_rows, expects) {
  for (let i = 0; i < actual_rows.length; i++) {
    const actual_row = actual_rows[i]
    const expect = expects[i]
    const ast = ourbigbook.AstNode.fromJSON(actual_row.ast_json)
    const source_location = ast.source_location
    assert.strictEqual(actual_row.idid, expect[0])
    assert.strictEqual(actual_row.path, expect[1])
    assert.strictEqual(source_location.line, expect[2])
    assert.strictEqual(source_location.column, expect[3])
  }
  assert.strictEqual(actual_rows.length, expects.length)
}

function assert_equal(description, output, expected_output) {
  it(description, ()=>{assert.strictEqual(output, expected_output);});
}

/** Assert that the conversion fails in a controlled way, giving correct
 * error line and column as the first error, and without throwing an
 * exception. Ideally, we should assert all errors. However, asserting
 * the first one correctly is the most critical part of it, because
 * errors can compound up, making later errors meaningless. So the message
 * only has to be 100% correct on the first error pointed out, to allow
 * the user to deterministically solve that problem first, and then move
 * on to the next. */
function assert_lib_error(description, input, line, column, path, options={}) {
  const new_convert_opts = Object.assign({}, options);
  new_convert_opts.error_line = line;
  new_convert_opts.error_column = column;
  new_convert_opts.error_path = path;
  assert_lib_ast(
    description,
    input,
    undefined,
    new_convert_opts
  );
}

const testdir = path.join(__dirname, TMP_DIRNAME, 'test')
fs.rmSync(testdir, { recursive: true, force: true });
fs.mkdirSync(testdir, { recursive: true });

// Test the ourbigbook executable via a separate child process call.
//
// The test runs in a clean temporary directory. If the test fails,
// the directory is cleaned up, so you can list the latest directory
// with:
//
// ls -crtl /tmp
//
// and then inspect it interactively to debug.
function assert_cli(
  description,
  options={}
) {
  it('cli: ' + description, async function () {
    options = Object.assign({}, options);
    if (!('args' in options)) {
      options.args = [];
    }
    if (!('assert_bigb' in options)) {
      options.assert_bigb = {};
    }
    if (!('assert_contains' in options)) {
      // Assert that given output file contain the given strings.
      // string -> [string|RegExp]
      // string matches: exact
      // RegExp matches: regexp matches at least once
      options.assert_contains = {};
    }
    if (!('assert_file_max_bytes' in options)) {
      options.assert_file_max_bytes = {};
    }
    if (!('assert_not_contains' in options)) {
      options.assert_not_contains = {};
    }
    if (!('assert_exists' in options)) {
      options.assert_exists = [];
    }
    if (!('assert_exists_sqlite' in options)) {
      options.assert_exists_sqlite = [];
    }
    if (!('assert_exit_status' in options)) {
      options.assert_exit_status = 0;
    }
    if (!('assert_not_exists' in options)) {
      options.assert_not_exists = [];
    }
    if (!('assert_stderr_contains' in options)) {
      // Assert that stderr contains string/regex matches.
      options.assert_stderr_contains = []
    }
    if (!('assert_stdout_contains' in options)) {
      // Assert that stdout contains string/regex matches.
      options.assert_stdout_contains = []
    }
    if (!('assert_stdout_not_contains' in options)) {
      // Assert that stdout does not contain string/regex matches.
      options.assert_stdout_not_contains = []
    }
    if (!('assert_not_xpath' in options)) {
      options.assert_not_xpath = {};
    }
    if (!('assert_xpath_stdout' in options)) {
      options.assert_xpath_stdout = [];
    }
    if (!('assert_xpath' in options)) {
      options.assert_xpath = {};
    }
    if (!('cwd' in options)) {
      options.cwd = '.';
    }
    if (!('filesystem' in options)) {
      options.filesystem = {};
    }
    if (!('pre_exec' in options)) {
      options.pre_exec = [];
    }
    if ('timeout' in options) {
      // https://stackoverflow.com/questions/15971167/how-to-increase-timeout-for-a-single-test-case-in-mocha
      this.timeout(options.timeout);
    }

    const tmpdir = path.join(testdir, this.test.title.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    // These slightly modified titles should still be unique, but who knows.
    // Not modifying them would require cd quoting.
    assert(!fs.existsSync(tmpdir));
    fs.mkdirSync(tmpdir);
    const cwd = path.relative(process.cwd(), path.join(tmpdir, options.cwd))
    if (!fs.existsSync(cwd)) {
      fs.mkdirSync(cwd);
    }
    update_filesystem(options.filesystem, tmpdir)
    process.env.PATH = process.cwd() + ':' + process.env.PATH
    const common_args = ['--add-test-instrumentation', '--fakeroot', tmpdir]
    if (ourbigbook_nodejs_front.postgres) {
      // Clear the database.
      const sequelize = await ourbigbook_nodejs_webpack_safe.createSequelize(
        { logging: false },
        { force: true },
      )
      await ourbigbook_nodejs_webpack_safe.destroy_sequelize(sequelize)
    }
    for (const entry of options.pre_exec) {
      if (entry.filesystem_update) {
        update_filesystem(entry.filesystem_update, tmpdir)
      }

      let cmd, args, status = 0;
      if (Array.isArray(entry)) {
        ;[cmd, args] = entry
      } else if (entry.cmd) {
        ;[cmd, args] = entry.cmd
        if (entry.status !== undefined) {
          status = entry.status
        }
      }
      if (cmd !== undefined) {
        if (cmd === 'ourbigbook') {
          args = common_args.concat(args)
        }
        const out = child_process.spawnSync(cmd, args, {cwd: cwd});
        assert.strictEqual(out.status, status, 'bad exit status\n' + exec_assert_message(out, cmd, args, cwd));
      }
    }
    const cmd = 'ourbigbook'
    const args = common_args.concat(options.args)
    const out = child_process.spawnSync(cmd, args, {
      cwd: cwd,
      input: options.stdin,
      env: { ...process.env, ...options.env },
    });
    const assert_msg = exec_assert_message(out, cmd, args, cwd);
    const stdout_str = out.stdout.toString(ourbigbook_nodejs_webpack_safe.ENCODING)
    const stderr_str = out.stderr.toString(ourbigbook_nodejs_webpack_safe.ENCODING)
    assert.strictEqual(out.status, options.assert_exit_status, assert_msg);
    for (const contains of options.assert_stdout_contains) {
      if (typeof contains === 'string') {
        assert.notStrictEqual(
          stdout_str.indexOf(contains),
          -1,
          `stdout should contain "${contains}"\n\n${assert_msg}`
        )
      } else if (contains.constructor === RegExp) {
        assert.notStrictEqual(
          stdout_str.match(contains),
          null,
          `stdout should match "${contains}"\n\n${assert_msg}`
        )
      }
    }
    for (const contains of options.assert_stdout_not_contains) {
      if (typeof contains === 'string') {
        assert.strictEqual(
          stdout_str.indexOf(contains),
          -1,
          `stdout should not contain "${contains}"\n\n${assert_msg}`
        )
      } else if (contains.constructor === RegExp) {
        assert.strictEqual(
          stdout_str.match(contains),
          null,
          `stdout should not match "${contains}"\n\n${assert_msg}`
        )
      }
    }
    for (const contains of options.assert_stderr_contains) {
      if (typeof contains === 'string') {
        assert.notStrictEqual(
          stderr_str.indexOf(contains),
          -1,
          `stderr should contain "${contains}"\n\n${assert_msg}`
        )
      } else if (contains.constructor === RegExp) {
        assert.notStrictEqual(
          stderr_str.match(contains),
          null,
          `stderr should match "${contains}"\n\n${assert_msg}`
        )
      }
    }
    for (const xpath_expr of options.assert_xpath_stdout) {
      assert_xpath(
        xpath_expr,
        stdout_str,
        {message: assert_msg},
      );
    }
    for (const relpath in options.assert_xpath) {
      const assert_msg_xpath = `path should match xpath: ${relpath}\n\n` + assert_msg;
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(fs.existsSync(fullpath), `path does not exist: ${fullpath}\n\n` + assert_msg);
      const html = fs.readFileSync(fullpath).toString(ourbigbook_nodejs_webpack_safe.ENCODING);
      for (const xpath_expr of options.assert_xpath[relpath]) {
        assert_xpath(xpath_expr, html, {message: assert_msg_xpath});
      }
    }
    for (const relpath in options.assert_not_xpath) {
      const assert_msg_xpath = `path should not match xpath: ${relpath}\n\n` + assert_msg;
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(fs.existsSync(fullpath), assert_msg_xpath);
      const html = fs.readFileSync(fullpath).toString(ourbigbook_nodejs_webpack_safe.ENCODING);
      for (const xpath_expr of options.assert_not_xpath[relpath]) {
        assert_xpath(xpath_expr, html, { message: assert_msg_xpath, count: 0 });
      }
    }
    for (const relpath of options.assert_exists) {
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(fs.existsSync(fullpath), exec_assert_message(
        out, cmd, args, cwd, 'path should exist: ' + relpath));
    }
    for (const relpath in options.assert_bigb) {
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(fs.existsSync(fullpath), `path does not exist: ${fullpath}`);
      const content = fs.readFileSync(fullpath).toString(ourbigbook_nodejs_webpack_safe.ENCODING);
      assert.strictEqual(options.assert_bigb[relpath], content, `path should contain: ${relpath}\n\n` + assert_msg);
    }
    for (const relpath in options.assert_contains) {
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(fs.existsSync(fullpath), `path does not exist: ${fullpath}\n\n` + assert_msg)
      const content = fs.readFileSync(fullpath).toString(ourbigbook_nodejs_webpack_safe.ENCODING)
      for (const contains of options.assert_contains[relpath]) {
        if (typeof contains === 'string') {
          assert.notStrictEqual(
            content.indexOf(contains),
            -1,
            `"${relpath}" should contain "${contains}". Contents:\n\`\`\`${content}\`\`\`\n\n` + assert_msg
          )
        } else if (contains.constructor === RegExp) {
          assert.notStrictEqual(
            content.match(contains),
            null,
            `"${relpath}" should match "${contains}". Contents:\n\`\`\`${content}\`\`\`\n\n` + assert_msg
          )
        }
      }
    }
    for (const relpath in options.assert_not_contains) {
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(fs.existsSync(fullpath), `path does not exist: ${fullpath}\n\n` + assert_msg)
      const content = fs.readFileSync(fullpath).toString(ourbigbook_nodejs_webpack_safe.ENCODING)
      for (const notContains of options.assert_not_contains[relpath]) {
        assert.strictEqual(
          content.indexOf(notContains),
          -1,
          `"${relpath}" should not contain "${notContains}"\n\n` + assert_msg,
        )
      }
    }
    for (const relpath in options.assert_file_max_bytes) {
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(fs.existsSync(fullpath), `path does not exist: ${fullpath}\n\n` + assert_msg)
      assert.ok(
        fs.statSync(fullpath).size < options.assert_file_max_bytes[relpath],
        `"${relpath}" should be smaller than ${options.assert_file_max_bytes[relpath]} bytes\n\n` + assert_msg,
      )
    }
    if (!ourbigbook_nodejs_front.postgres) {
      for (const relpath of options.assert_exists_sqlite) {
        const fullpath = path.join(tmpdir, relpath);
        assert.ok(fs.existsSync(fullpath), exec_assert_message(
          out, cmd, args, cwd, 'path should exist: ' + relpath));
      }
    }
    for (const relpath of options.assert_not_exists) {
      const fullpath = path.join(tmpdir, relpath);
      assert.ok(!fs.existsSync(fullpath), exec_assert_message(
        out, cmd, args, cwd, 'path should not exist: ' + relpath));
    }
  });
}

/** Determine if a given Ast argument has a subset.
 *
 * For each element of the array, only the subset of each object is checked.
 *
 * @param {Array[AstNode]} unmodified array of AstNode as output by convert
 * @param {Array[Object]} lightweight AstNode notation containing only built-in JavaScript objects
 *        such as dict, array and string, to make writing tests a bit less verbose.
 * @return {Bool} true iff ast_subset is a subset of this node
 */
function ast_arg_has_subset(arg, subset, extra_returns) {
  if (arg.length() !== subset.length) {
    extra_returns.fail_reason = `arg.length !== subset.length ${arg.length()} ${subset.length}
arg: ${JSON.stringify(arg, null, 2)}
subset: ${JSON.stringify(subset, null, 2)}
`;
    return false;
  }
  for (let i = 0; i < arg.length(); i++) {
    if (!ast_has_subset(arg.get(i), subset[i], extra_returns))
      return false;
  }
  return true;
}

/** See: ast_arg_has_subset. */
function ast_has_subset(ast, ast_subset, extra_returns) {
  for (const ast_subset_prop_name in ast_subset) {
    if (!(ast_subset_prop_name in ast)) {
      extra_returns.fail_reason = `!(ast_subset_prop_name in ast: ${ast_subset_prop_name} ${ast_subset_prop_name}`;
      return false
    }
    const ast_prop = ast[ast_subset_prop_name];
    const ast_subset_prop = ast_subset[ast_subset_prop_name];
    if (ast_subset_prop_name === 'args') {
      for (const ast_subset_arg_name in ast_subset_prop) {
        if (!(ast_subset_arg_name in ast_prop)) {
          extra_returns.fail_reason = `!(ast_subset_arg_name in ast_prop): ${ast_subset_prop_name} ${ast_subset_arg_name}`;
          return false;
        }
        if (!ast_arg_has_subset(ast_prop[ast_subset_arg_name], ast_subset_prop[ast_subset_arg_name], extra_returns))
          return false;
      }
    } else {
      if (ast_prop !== ast_subset_prop) {
        extra_returns.fail_reason = `ast_prop !== ast_subset_prop: '${ast_subset_prop_name}' '${ast_prop}' '${ast_subset_prop}'`;
        return false;
      }
    }
  }
  return true;
}

/** Shortcut to create node with a 'content' argument for ast_arg_has_subset.
 *
 * @param {Array} the argument named content, which is very common across macros.
 *                If undefined, don't add a content argument at all.
 */
function a(macro_name, content, extra_args={}, extra_props={}) {
  let args = extra_args;
  if (content !== undefined) {
    args.content = content;
  }
  return Object.assign(
    {
      'macro_name': macro_name,
      'args': args,
    },
    extra_props
  );
}

// TODO we should get rid of this overbloated mess.
const default_filesystem = {
  'include-one-level-1.bigb': `= cc

dd
`,
  'include-one-level-2.bigb': `= ee

ff
`,
  'include-two-levels.bigb': `= ee

ff

== gg

hh
`,
  'include-two-levels-parent.bigb': `= Include two levels parent

h1 content

= Include two levels parent h2
{parent=include-two-levels-parent}

h2 content
`,
  'include-two-levels-subdir/index.bigb': `= Include two levels subdir h1

== Include two levels subdir h2
`,
  'include-with-error.bigb': `= bb

\\reserved_undefined
`,
}
// Saner version of default_filesystem to which we can slowly migrate.
const default_filesystem2 = {
  'include-one-level-1.bigb': `= Include one level 1

Include one level 1 paragraph.
`,
  'include-one-level-2.bigb': `= Include one level 2

Include one level 2 paragraph.
`,
}

function exec_assert_message(out, cmd, args, cwd, msg_extra) {
  let ret = ''
  if (msg_extra !== undefined) {
    ret = msg_extra + '\n\n'
  }
  ret += `cmd: cd ${cwd} && ${cmd} ${args.join(' ')}
stdout:
${out.stdout.toString(ourbigbook_nodejs_webpack_safe.ENCODING)}

stderr:
${out.stderr.toString(ourbigbook_nodejs_webpack_safe.ENCODING)}`;
  return ret;
}

function header_file_about_ast(path, type='file') {
  return a('P', [
    t(`This section is about the ${type}: `),
    a('b', [
      a('a', undefined, {href: [t(path)]})
    ]),
  ])
}

/** Shortcut to create plaintext nodes for ast_arg_has_subset, we have too many of those. */
function t(text) { return {'macro_name': 'plaintext', 'text': text}; }

function update_filesystem(filesystem, tmpdir) {
  for (const relpath in filesystem) {
    const file_content = filesystem[relpath]
    const file_path = path.join(tmpdir, relpath)
    if (
      // This special value means deletion.
      file_content === null
    ) {
      fs.unlinkSync(file_path)
    } else {
      // This is the string that will be written to the file.
      const dirpath = path.join(tmpdir, path.parse(relpath).dir);
      fs.mkdirSync(dirpath, { recursive: true });
      fs.writeFileSync(file_path, file_content);
    }
  }
}

// Empty document.
assert_lib_ast('empty document', '', []);

// Tokenizer
assert_lib_ast('tokenizer: CRLF',
  `p1\r\n\r\np2\r\n`,
  [
    a('P', [t('p1')]),
    a('P', [t('p2')]),
  ]
)

// Paragraphs.
for (const [input, contents] of [
  ['$a*b*c$', [a('m', [t('a*b*c')])]],
  ['**bold** and *italic*', [a('b', [t('bold')]), t(' and '), a('i', [t('italic')])]],
  ['***both***', [a('b', [a('i', [t('both')])])]],
  ['**bold *italic***', [a('b', [t('bold '), a('i', [t('italic')])])]],
  ['*italic **bold***', [a('i', [t('italic '), a('b', [t('bold')])])]],
  ['**with \\i[a macro]**', [a('b', [t('with '), a('i', [t('a macro')])])]],
  ['\\b[*nested*]', [a('b', [a('i', [t('nested')])])]],
  ['\\*literal\\* and \\*\\*literal\\*\\*', [t('*literal* and **literal**')]],
  ['unmatched *star and **stars', [t('unmatched *star and **stars')]],
  ['a * b and ** spaced **', [t('a * b and ** spaced **')]],
  ['*across\nlines*', [t('*across'), a('br'), t('lines*')]],
  ['`*code*`', [a('c', [t('*code*')])]],
  ['\\i[[**literal**]]', [a('i', [t('**literal**')])]],
  ['*before \\i[inside*]', [t('*before '), a('i', [t('inside*')])]],
]) {
  assert_lib_ast(`emphasis shorthand: ${JSON.stringify(input)}`, input, [a('P', contents)])
}
assert_lib_ast('emphasis shorthand: list markers still work', '* **bold**\n* *italic*\n',
  [a('Ul', [a('L', [a('b', [t('bold')])]), a('L', [a('i', [t('italic')])])])],
)
assert_lib_ast('emphasis shorthand: headers', '= **Bold** *italic*', undefined, {
  assert_xpath_stdout: [
    '//x:h1//x:b[text()="Bold"]',
    '//x:h1//x:i[text()="italic"]',
  ],
})
assert_lib_ast('emphasis shorthand: asterisks do not terminate automatic URLs',
  'https://example.com/a*b*c https://example.com/*\n\n*https://example.com*', undefined, {
    assert_xpath_stdout: [
      '//x:a[@href="https://example.com/a*b*c" and text()="example.com/a*b*c"]',
      '//x:a[@href="https://example.com/*"]',
      '//x:a[@href="https://example.com*"]',
    ],
    assert_not_xpath_stdout: ['//x:i', '//x:b'],
  },
)
for (const [input, contents] of [
  ['Check out: **https://OurBigBook.com**, the best way', [
    t('Check out: '), a('b', [a('a', undefined, { href: [t('https://OurBigBook.com')] })]), t(', the best way'),
  ]],
  ['**See https://example.com/a*b**.', [
    a('b', [t('See '), a('a', undefined, { href: [t('https://example.com/a*b')] })]), t('.'),
  ]],
  ['**https://example.com/a**b/**** and https://example.com/\\***', [
    a('b', [
      a('a', undefined, { href: [t('https://example.com/a**b/****')] }),
      t(' and '), a('a', undefined, { href: [t('https://example.com/*')] }),
    ]),
  ]],
  ['***https://example.com/***', [
    a('b', [a('i', [a('a', undefined, { href: [t('https://example.com/')] })])]),
  ]],
  ['**done** https://example.com/**', [
    a('b', [t('done')]), t(' '), a('a', undefined, { href: [t('https://example.com/**')] }),
  ]],
  ['**open\nhttps://example.com/**', [
    t('**open'), a('br'), a('a', undefined, { href: [t('https://example.com/**')] }),
  ]],
  ['**\\i[https://example.com/**]**', [
    a('b', [a('i', [a('a', undefined, { href: [t('https://example.com/**')] })])]),
  ]],
]) {
  assert_lib_ast(`emphasis shorthand: automatic link in ${JSON.stringify(input)}`, input, [a('P', contents)])
}
assert_lib_ast('p: one paragraph implicit no split headers', 'ab\n',
  [a('P', [t('ab')])],
)
assert_lib_ast('p: one paragraph explicit', '\\P[ab]\n',
  [a('P', [t('ab')])],
)
assert_lib_ast('p: two paragraphs', 'p1\n\np2\n',
  [
    a('P', [t('p1')]),
    a('P', [t('p2')]),
  ]
)
assert_lib_ast('p: three paragraphs',
  'p1\n\np2\n\np3\n',
  [
    a('P', [t('p1')]),
    a('P', [t('p2')]),
    a('P', [t('p3')]),
  ]
)
assert_lib_ast('p: shorthand paragraph at start of sane quote',
  '\\Q[\n\naa]\n',
  [
    a('Q', [
      a('P', [t('aa')])]
    ),
  ]
)
assert_lib_ast('p: space-only line is not ignored outside of list indent',
  // Otherwise it would blow up on 3 newline detection. And this happens on bigb output from:
  // ``
  // \TestSaneOnly[]<space>
  //
  //
  // b
  // ``
  // so making a valid construct lead to a conversion error.
  'a\n \n\nb',
  [
    a('P', [
      t('a'),
      a('br'),
      t(' '),
    ]),
    a('P', [
      t('b'),
    ]),
  ],
)
assert_lib_error('p: paragraph with three newlines is an error', 'p1\n\n\np2\n', 3, 1);
assert_lib_error('p: paragraph with four newlines is an error', 'p1\n\n\n\np2\n', 3, 1);
assert_lib_error('p: list indented paragraph with three newlines is an error', '* p1\n  \n  \n  p2\n', 3, 1);
assert_lib_error('p: list semi indented paragraph with three newlines is an error', '* p1\n  \n\n  p2\n', 3, 1);
assert_lib_ast('p: one newline at the end of document is ignored', 'p1\n', [a('P', [t('p1')])]);
assert_lib_error('p: two newlines at the end of document gives an error', 'p1\n\n', 2, 1);
assert_lib_error('p: three newlines at the end of document gives an error', 'p1\n\n\n', 2, 1);

// List.
// \L
const l_with_explicit_ul_expect = [
  a('P', [t('ab')]),
  a('Ul', [
    a('L', [t('cd')]),
    a('L', [t('ef')]),
  ]),
  a('P', [t('gh')]),
];
assert_lib_ast('list: with explicit ul and no extra spaces',
  `ab

\\Ul[\\L[cd]\\L[ef]]

gh
`,
  l_with_explicit_ul_expect
)
assert_lib_ast('list: shorthand with empty line after spaces',
  `ab

* cd
\u{20}\u{20}
  ef

gh
`,
  [
    a('P', [t('ab')]),
    a('Ul', [
      a('L', [
        a('P', [t('cd')]),
        a('P', [t('ef')]),
      ])
    ]),
    a('P', [t('gh')]),
  ],
)
assert_lib_ast('list: with implicit ul sane',
  `ab

\\L[cd]
\\L[ef]

gh
`,
  l_with_explicit_ul_expect
)
assert_lib_ast('list: with implicit ul shorthand simple',
  `ab

* cd
* ef

gh
`,
  l_with_explicit_ul_expect
)
assert_lib_ast('list: with implicit ul shorthand and title',
  `ab

* cd
{id=asdf}

ef
`,
  [
    a('P', [t('ab')]),
    a('Ul', [
      a('L', [t('cd')], {id : [t('asdf')]}),
    ]),
    a('P', [t('ef')]),
  ]
)
assert_lib_ast('list: empty shorthand item without a space',
  `* ab
*
* cd
`,
  [
  a('Ul', [
    a('L', [t('ab')]),
    a('L', []),
    a('L', [t('cd')]),
  ]),
]
)
assert_lib_ast('list: ordered list',
  `ab

\\Ol[
\\L[cd]
\\L[ef]
]

gh
`,
[
  a('P', [t('ab')]),
  a('Ol', [
    a('L', [t('cd')]),
    a('L', [t('ef')]),
  ]),
  a('P', [t('gh')]),
]
)
assert_lib_ast('list: with paragraph sane',
  `\\L[
aa

bb
]
`,
  [
    a('Ul', [
      a('L', [
        a('P', [t('aa')]),
        a('P', [t('bb')]),
      ]),
    ]),
  ]
)
assert_lib_ast('list: with paragraph shorthand',
  `* aa

  bb
`,
  [
    a('Ul', [
      a('L', [
        a('P', [t('aa')]),
        a('P', [t('bb')]),
      ]),
    ]),
  ]
)
assert_lib_ast('list: with multiline paragraph shorthand',
  `* aa

  bb
  cc
`,
  [
    a('Ul', [
      a('L', [
        a('P', [t('aa')]),
        a('P', [
          t('bb'),
          a('br'),
          t('cc'),
        ]),
      ]),
    ]),
  ]
)
// https://github.com/ourbigbook/ourbigbook/issues/54
assert_lib_ast('list: shorthand list with literal no error',
  `* aa

  \`\`
  bb
  cc
  \`\`
`,
  [
    a('Ul', [
      a('L', [
        a('P', [t('aa')]),
        a('C', [t('bb\ncc')]),
      ]),
    ]),
  ]
)
assert_lib_error('list: shorthand list with literal with error',
  `* aa

  \`\`
  bb
cc
  \`\`
`,
  4, 1
)
assert_lib_ast('list: shorthand list with literal with double newline is not an error',
  `* aa

  \`\`
  bb

  cc
  \`\`
`,
  [
    a('Ul', [
      a('L', [
        a('P', [t('aa')]),
        a('C', [t('bb\n\ncc')]),
      ]),
    ]),
  ]
)
// https://github.com/ourbigbook/ourbigbook/issues/53
assert_lib_ast('list: shorthand list with element with newline separated arguments',
  `* aa

  \`\`
  bb
  \`\`
  {id=cc}
`,
  [
    a('Ul', [
      a('L', [
        a('P', [t('aa')]),
        a('C', [t('bb')], {id: [t('cc')]}),
      ]),
    ]),
  ]
)
assert_lib_ast('list: shorthand list inside paragraph',
  `aa
* bb
* cc
dd
`,
  [
    a('P', [
      t('aa'),
      a('Ul', [
        a('L', [t('bb')]),
        a('L', [t('cc')]),
      ]),
      t('dd'),
    ]),
  ]
)
assert_lib_ast('list: shorthand list at start of positional argument with newline',
  `\\Q[
* bb
* cc
]
`,
  [
    a('Q', [
      a('Ul', [
        a('L', [t('bb')]),
        a('L', [t('cc')]),
      ]),
    ]),
  ]
)
assert_lib_ast('list: shorthand list at start of positional argument without newline',
  `\\Q[* bb
* cc
]
`,
  [
    a('Q', [
      a('Ul', [
        a('L', [t('bb')]),
        a('L', [t('cc')]),
      ]),
    ]),
  ]
)
assert_lib_ast('list: shorthand list at end of positional argument without newline',
  `\\Q[
* bb
* cc]
`,
  [
    a('Q', [
      a('Ul', [
        a('L', [t('bb')]),
        a('L', [t('cc')]),
      ]),
    ]),
  ]
)
assert_lib_ast('list: shorthand list at start of named argument with newline',
  `\\Image[http://example.com]
{description=
* bb
* cc
}
`,
  [
    a('Image', undefined, {
      description: [
        a('Ul', [
          a('L', [t('bb')]),
          a('L', [t('cc')]),
        ]),
      ],
    }),
  ]
)
assert_lib_ast('list: shorthand list at start of named argument without newline',
  `\\Image[http://example.com]
{description=* bb
* cc
}
`,
  [
    a('Image', undefined, {
      description: [
        a('Ul', [
          a('L', [t('bb')]),
          a('L', [t('cc')]),
        ]),
      ],
    }),
  ]
)
//assert_lib_ast('list: shorthand list at end of named argument without newline',
//  // TODO https://github.com/ourbigbook/ourbigbook/issues/246
//  `\\Image[http://example.com]
//{description=
//* bb
//* cc}
//`,
//  [
//    a('Image', undefined, {
//      description: [
//        a('Ul', [
//          a('L', [t('bb')]),
//          a('L', [t('cc')]),
//        ]),
//      ],
//    }),
//  ]
//);
assert_lib_ast('list: nested list shorthand',
  `* aa
  * bb
`,
  [
    a('Ul', [
      a('L', [
        t('aa'),
        a('Ul', [
          a('L', [
            t('bb')
          ]),
        ]),
      ]),
    ]),
  ]
)
assert_lib_ast('list: extra nesting outside of list does not create a list',
  // https://github.com/ourbigbook/ourbigbook/issues/345
  `  * aa\n`,
  [ a('P', [t('  * aa')]) ],
)
assert_lib_ast('list: extra nesting inside of list does not create a list',
  // https://github.com/ourbigbook/ourbigbook/issues/345
  `* aa
    * bb
`,
  [
    a('Ul', [
      a('L', [
        t('aa'),
        a('br'),
        t('  * bb')
      ]),
    ]),
  ]
)
assert_lib_ast('list: escape shorthand list at start of document',
  '\\* a',
  [a('P', [t('* a')])],
)
assert_lib_ast('list: escape shorthand list after a newline',
  `a
\\* b`,
  [a('P', [
    t('a'),
    a('br'),
    t('* b'),
  ])],
)
assert_lib_ast('list: escape shorthand list inside list indent',
  `* a
  \\* b`,
  [
    a('Ul', [
      a('L', [
        t('a'),
        a('br'),
        t('* b'),
      ]),
    ]),
  ]
)
assert_lib_ast('list: asterisk in the middle of line does not need to be escaped',
  'a * b',
  [a('P', [t('a * b')])],
)
// https://github.com/ourbigbook/ourbigbook/issues/81
assert_lib_ast('list: shorthand list immediately inside shorthand list',
  `* * aa
  * bb
  * cc
`,
  [
    a('Ul', [
      a('L', [
        a('Ul', [
          a('L', [t('aa')]),
          a('L', [t('bb')]),
          a('L', [t('cc')]),
        ]),
      ]),
    ]),
  ]
)
// https://github.com/ourbigbook/ourbigbook/issues/81
assert_lib_ast('list: with Unicode characters',
  // https://www.compart.com/en/unicode/U+1F331 Seedling
  `* \u{1F331}
* bb
`,
  [
    a('Ul', [
      a('L', [t('\u{1F331}')]),
      a('L', [t('bb')]),
    ]),
  ]
)

// Table.
const tr_with_explicit_table_expect = [
  a('P', [t('ab')]),
  a('Table', [
    a('Tr', [
      a('Th', [t('cd')]),
      a('Th', [t('ef')]),
    ]),
    a('Tr', [
      a('Td', [t('00')]),
      a('Td', [t('01')]),
    ]),
    a('Tr', [
      a('Td', [t('10')]),
      a('Td', [t('11')]),
    ]),
  ]),
  a('P', [t('gh')]),
];
assert_lib_ast('table: tr with explicit table',
  `ab

\\Table[
\\Tr[
\\Th[cd]
\\Th[ef]
]
\\Tr[
\\Td[00]
\\Td[01]
]
\\Tr[
\\Td[10]
\\Td[11]
]
]

gh
`,
  tr_with_explicit_table_expect
)
assert_lib_ast('table: tr with implicit table',
  `ab

\\Tr[
\\Th[cd]
\\Th[ef]
]
\\Tr[
\\Td[00]
\\Td[01]
]
\\Tr[
\\Td[10]
\\Td[11]
]

gh
`,
  tr_with_explicit_table_expect
)
assert_lib_ast('table: fully implicit table',
  `ab

|| cd
|| ef

| 00
| 01

| 10
| 11

gh
`,
  tr_with_explicit_table_expect
)
assert_lib_ast('table: shorthand table inside shorthand list inside shorthand table',
  `| 00
| 01

  * l1
  * l2

    | 20
    | 21

    | 30
    | 31

| 10
| 11
`,
  [
    a('Table', [
      a('Tr', [
        a('Td', [t('00')]),
        a('Td', [
          a('P', [t('01')]),
          a('Ul', [
            a('L', [t('l1')]),
            a('L', [
              a('P', [t('l2')]),
              a('Table', [
                a('Tr', [
                  a('Td', [t('20')]),
                  a('Td', [t('21')]),
                ]),
                a('Tr', [
                  a('Td', [t('30')]),
                  a('Td', [t('31')]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
      a('Tr', [
        a('Td', [t('10')]),
        a('Td', [t('11')]),
      ]),
    ]),
  ]
)
// https://github.com/ourbigbook/ourbigbook/issues/81
assert_lib_ast('table: shorthand table immediately inside shorthand list',
  `* | 00
  | 01

  | 10
  | 11
`,
  [
    a('Ul', [
      a('L', [
        a('Table', [
          a('Tr', [
            a('Td', [t('00')]),
            a('Td', [t('01')]),
          ]),
          a('Tr', [
            a('Td', [t('10')]),
            a('Td', [t('11')]),
          ]),
        ]),
      ]),
    ])
  ]
)
assert_lib_ast('table: shorthand table body with empty cell and no space',
  `| 00
|
| 02
`, [
  a('Table', [
    a('Tr', [
      a('Td', [t('00')]),
      a('Td', []),
      a('Td', [t('02')]),
    ]),
  ]),
],
)
assert_lib_ast('table: shorthand table head with empty cell and no space',
  `|| 00
||
|| 02
`, [
  a('Table', [
    a('Tr', [
      a('Th', [t('00')]),
      a('Th', []),
      a('Th', [t('02')]),
    ]),
  ]),
],
)
assert_lib_ast('table: implicit table escape', '\\| a\n',
  [a('P', [t('| a')])],
)
assert_lib_ast("table: pipe space in middle of line don't need escape", 'a | b\n',
  [a('P', [t('a | b')])],
)
assert_lib_ast('table: auto_parent consecutive implicit tr and l',
  `\\Tr[\\Td[ab]]
\\L[cd]
`,
[
  a('P', [
    a('Table', [
      a('Tr', [
        a('Td', [t('ab')]),
      ]),
    ]),
    a('Ul', [
      a('L', [t('cd')]),
    ]),
  ]),
]
)
assert_lib_ast('table: table with id has caption',
  `\\Table{id=ab}
[
| 00
| 01
]
`,
  [
    a('Table', [
      a('Tr', [
        a('Td', [t('00')]),
        a('Td', [t('01')]),
      ]),
    ], {}, { id: 'ab' }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Table 1']",
    ]
  }
)
assert_lib_ast('table: table with title has caption',
  `\\Table{title=a b}
[
| 00
| 01
]
`,
  [
    a('Table', [
      a('Tr', [
        a('Td', [t('00')]),
        a('Td', [t('01')]),
      ]),
    ], {}, { id: 'table-a-b' }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Table 1. ']",
    ]
  }
)
assert_lib_ast('table: table with description has caption',
  `\\Table{description=a b}
[
| 00
| 01
]
`,
  [
    a('Table', [
      a('Tr', [
        a('Td', [t('00')]),
        a('Td', [t('01')]),
      ]),
    ], {}, { id: '-/1' }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Table 1. ']",
    ]
  }
)
assert_lib_ast('table: table without id, title, nor description does not have caption',
  `\\Table[
| 00
| 01
]
`,
  [
    a('Table', [
      a('Tr', [
        a('Td', [t('00')]),
        a('Td', [t('01')]),
      ]),
    ]),
  ],
  {
    assert_not_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Table 1']",
    ]
  }
)
assert_lib_ast('table: without id, title, nor description does not increment the table count',
  `\\Table{id=0}[
| 00
| 01
]

\\Table[
| 10
| 11
]

\\Table{id=1}[
| 20
| 21
]
`,
  [
    a('Table', [
      a('Tr', [
        a('Td', [t('00')]),
        a('Td', [t('01')]),
      ]),
    ]),
    a('Table', [
      a('Tr', [
        a('Td', [t('10')]),
        a('Td', [t('11')]),
      ]),
    ]),
    a('Table', [
      a('Tr', [
        a('Td', [t('20')]),
        a('Td', [t('21')]),
      ]),
    ]),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Table 1']",
      "//x:span[@class='caption-prefix' and text()='Table 2']",
    ],
    assert_not_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Table 3']",
    ],
  },
)
assert_lib_error('table: row with less columns than th',
  `|| 1 1
|| 1 2

| 2 1
| 2 2

| 3 1

| 4 1
| 4 2
`,
  7, 1
)
assert_lib_error('table: row with less columns than first tr without th',
  `| 1 1
| 1 2

| 2 1
| 2 2

| 3 1

| 4 1
| 4 2
`,
  7, 1
)
assert_lib_error('table: forbid th in the middle of td',
  // We add thead and tbody automatically and thead is not allowed after tbody
  `| 1 1
| 1 2

| 2 1
| 2 2

|| 3 1
|| 3 2

| 4 1
| 4 2
`,
  7, 1
)

// Images.
// \Image
// \image
describe('image dimensions', function () {
  it('loads Node helpers without resolving a package self-link', function () {
    const result = child_process.spawnSync(process.execPath, ['-e', `
      const assert = require('assert')
      const fs = require('fs')
      const path = require('path')
      const Module = require('module')
      const resolve = Module._resolveFilename
      Module._resolveFilename = function(request, ...args) {
        if (request === 'ourbigbook/package.json') {
          const error = new Error("Cannot find module 'ourbigbook/package.json'")
          error.code = 'MODULE_NOT_FOUND'
          throw error
        }
        return resolve.call(this, request, ...args)
      }
      const helpers = require('./nodejs')
      assert.strictEqual(helpers.PACKAGE_PATH, process.cwd())
      assert.strictEqual(helpers.DIST_PATH, path.join(process.cwd(), 'dist'))
      assert(fs.existsSync(helpers.DEFAULT_TEX_PATH))
      assert.strictEqual(typeof helpers.imageDimensions, 'function')
    `], { cwd: __dirname, encoding: 'utf8', timeout: 10000 })
    assert.strictEqual(result.status, 0, result.stdout + result.stderr)
  })

  it('reads raster, SVG and oriented JPEG metadata, with nulls for unknown files', async function () {
    const sharp = require('sharp')
    const { imageDimensions } = require('./nodejs')
    const image = () => sharp({ create: { width: 7, height: 5, channels: 3, background: 'white' } })
    for (const format of ['png', 'jpeg', 'webp', 'gif', 'tiff']) {
      assert.deepStrictEqual(await imageDimensions(await image().toFormat(format).toBuffer()), { width: 7, height: 5 })
    }
    assert.deepStrictEqual(await imageDimensions(await image().jpeg().withMetadata({ orientation: 6 }).toBuffer()), { width: 5, height: 7 })
    for (const [svg, expected] of [
      ['<svg xmlns="http://www.w3.org/2000/svg" width="10cm" height="5cm"/>', { width: 283, height: 142 }],
      ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><rect width="12" height="8"/></svg>', { width: 800, height: 600 }],
      ['<svg', { width: null, height: null }],
    ]) assert.deepStrictEqual(await imageDimensions(Buffer.from(svg)), expected)
    assert.deepStrictEqual(await imageDimensions(Buffer.from('text')), { width: null, height: null })
    assert.deepStrictEqual(await imageDimensions(__dirname), { width: null, height: null })
  })

  it('preserves explicit sizes, fallback heights and inline anchors without a database', async function () {
    const cases = [
      ['\\Image[photo.png]', /<img[^>]*height="5" width="7"/],
      ['\\Image[photo.png]{height=20}', /<img[^>]*height="20"(?! width)/],
      ['\\Image[photo.png]{width=30}', /<img[^>]*width="30"/],
      ['\\Image[photo.png]{height=20}{width=30}', /<img[^>]*height="20" width="30"/],
      ['\\Image[missing.png]', /<img[^>]*height="315"/],
      ['\\Image[https://example.com/photo.png]', /<img[^>]*height="315"/],
      ['\\Video[movie.mp4]', /<video[^>]*height="315"/],
      ['\\image[photo.png]{id=picture}\n\n\\x[picture]', /<img[^>]*id="picture"[^>]*height="5" width="7"/],
    ]
    for (const [source, expected] of cases) {
      const extra = {}
      const html = await ourbigbook.convert(source, {
        body_only: true,
        getAFileMetadata: () => ({ 'photo.png': { width: 7, height: 5 } }),
      }, extra)
      assert.deepStrictEqual(extra.errors, [])
      assert.match(html, expected)
      if (source === '\\Image[photo.png]{width=30}') assert(!/<img[^>]*height=/.test(html))
    }
  })

  it('caches local reads and refreshes dimensions when the image changes', async function () {
    const { imageDimensionsReader } = require('./nodejs')
    const dir = fs.mkdtempSync(path.join(testdir, 'image-dimensions-'))
    const filename = path.join(dir, 'photo.svg')
    fs.writeFileSync(filename, '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"/>')
    const read = imageDimensionsReader()
    const first = await read(filename)
    assert.deepStrictEqual(first, { width: 12, height: 8 })
    assert.strictEqual(await read(filename), first)
    fs.writeFileSync(filename, '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"/>')
    assert.deepStrictEqual(await read(filename), { width: 120, height: 80 })
    assert.deepStrictEqual(await read(dir), {})
  })
})

assert_lib_ast('image: block simple',
  `ab

\\Image[cd]

gh
`,
  [
    a('P', [t('ab')]),
    a('Image', undefined, {src: [t('cd')]}),
    a('P', [t('gh')]),
  ],
  {
    filesystem: { cd: '' },
    assert_xpath_stdout: [
      `//x:a[@href='${ourbigbook.RAW_PREFIX}/cd']//x:img[@src='${ourbigbook.RAW_PREFIX}/cd']`,
    ],
  },
)
assert_lib_ast('image: detected natural dimensions are used when no size is given',
  `\\Image[cd]\n`,
  [
    a('Image', undefined, {src: [t('cd')]}),
  ],
  {
    filesystem: { cd: '' },
    convert_opts: {
      getAFileMetadata: () => ({ cd: { width: 123, height: 45 } }),
    },
    assert_xpath_stdout: [
      `//x:img[@src='${ourbigbook.RAW_PREFIX}/cd' and @height='45' and @width='123']`,
    ],
  },
)
assert_lib_ast('image: inline simple',
  `ab

\\image[cd]

gh
`,
  [
    a('P', [t('ab')]),
    a('P', [a('image', undefined, {src: [t('cd')]})] ),
    a('P', [t('gh')]),
  ],
  {
    filesystem: { cd: '' },
    assert_xpath_stdout: [
      `//x:img[@src='${ourbigbook.RAW_PREFIX}/cd']`,
    ],
  },
)
assert_lib_ast('image: link argument',
  `ab

\\Image[cd]{link=http://example.com}

gh
`,
  [
    a('P', [t('ab')]),
    a('Image', undefined, {src: [t('cd')]}),
    a('P', [t('gh')]),
  ],
  {
    filesystem: { cd: '' },
    assert_xpath_stdout: [
      `//x:a[@href='http://example.com']//x:img[@src='${ourbigbook.RAW_PREFIX}/cd']`,
    ],
  },
)
assert_lib_ast('video: simple',
  `ab

\\Video[cd]

gh
`,
  [
    a('P', [t('ab')]),
    a('Video', undefined, {src: [t('cd')]}),
    a('P', [t('gh')]),
  ],
  {
    filesystem: { cd: '' },
    assert_xpath_stdout: [
      `//x:video[@src='${ourbigbook.RAW_PREFIX}/cd']`,
    ],
  },
)
assert_lib_ast('image: title',
  `\\Image[ab]{title=c d}`,
  [
    a('Image', undefined, {
      src: [t('ab')],
      title: [t('c d')],
    }),
  ],
  { filesystem: { ab: '' } },
)
assert_lib_error('image: unknown provider',
  `\\Image[ab]{provider=reserved_undefined}`,
  1, 11
)
assert_lib_error('image: provider that does not match actual source',
  `\\Image[https://upload.wikimedia.org/wikipedia/commons/5/5b/Gel_electrophoresis_insert_comb.jpg]{provider=local}`,
  1, 96
)
assert_lib_stdin('image: provider that does match actual source',
  `\\Image[https://upload.wikimedia.org/wikipedia/commons/5/5b/Gel_electrophoresis_insert_comb.jpg]{provider=wikimedia}`,
)
assert_lib_ast('image: image with id has caption',
  `\\Image[aa]{id=bb}{external}\n`,
  [
    a('Image', undefined, {
      src: [t('aa')],
      id: [t('bb')],
    }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Figure 1']",
    ]
  }
)
assert_lib_ast('image: image with title has caption',
  `\\Image[aa]{title=b b}{external}\n`,
  [
    a('Image', undefined, {
      src: [t('aa')],
      title: [t('b b')],
    }, {}, { id: 'b-b' }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Figure 1. ']",
    ]
  }
)
assert_lib_ast('image: image with description has caption',
  `\\Image[aa]{description=b b}{external}\n`,
  [
    a('Image', undefined, {
      src: [t('aa')],
      description: [t('b b')],
    }, {}, { id: '-/1' }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Figure 1. ']",
    ]
  }
)
assert_lib_ast('image: image with source has caption',
  `\\Image[aa]{source=b b}{external}\n`,
  [
    a('Image', undefined, {
      src: [t('aa')],
      source: [t('b b')],
    }, {}, { id: '-/1' }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Figure 1. ']",
    ]
  }
)
assert_lib_ast('image: image without id, title, description nor source does not have caption',
  `\\Image[aa]{external}
`,
  [
    a('Image', undefined, {
      src: [t('aa')],
    }, {}, { id: '-/1' }),
  ],
  {
    assert_not_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Figure 1']",
    ]
  }
)
assert_lib_ast('image: image without id, title, description nor source does not increment the image count',
  `\\Image[aa]{id=aa}{external}

\\Image[bb]{external}

\\Image[cc]{id=cc}{external}
`,
  [
    a('Image', undefined, { src: [t('aa')], }, {}, { id: 'aa' }),
    a('Image', undefined, { src: [t('bb')], }, {}, { id: '-/2' }),
    a('Image', undefined, { src: [t('cc')], }, {}, { id: 'cc' }),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Figure 1']",
      "//x:span[@class='caption-prefix' and text()='Figure 2']",
    ],
    assert_not_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Figure 3']",
    ],
  },
)
assert_lib_ast('image: title with x to header in another file does not blow up',
  `= Toplevel

\\Image[aa]{title=My \\x[notindex]}{external}

\\Include[notindex]
`,
  undefined,
  {
    convert_before_norender: ['index.bigb', 'notindex.bigb'],
    filesystem: {
     'notindex.bigb': `= notindex h1
`,
    },
    input_path_noext: 'index',
  }
)
assert_lib('link to image in other files that has title with x to header in another file',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[image-my-notindex]

\\Include[image]
\\Include[notindex]
`,
     'image.bigb': `= image h1

\\Image[aa]{title=My \\x[notindex]}{external}
`,
     'notindex.bigb': `= notindex h1
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:a[@href='image.html#image-my-notindex' and text()='Figure \"My notindex h1\"']",
      ],
    },
  }
)
assert_lib('link to image in other files that has title with x to synonym header in another file',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[image-my-notindex-h1-2]

\\Include[image]
\\Include[notindex]
`,
     'image.bigb': `= image h1

\\Image[aa]{title=My \\x[notindex-h1-2]}{external}
`,
     'notindex.bigb': `= notindex h1

= notindex h1 2
{synonym}
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:a[@href='image.html#image-my-notindex-h1-2' and text()='Figure \"My notindex h1 2\"']",
      ],
    },
  }
)
assert_lib('link to image in other files that has title with two x to other headers',
  // check_db extra ID removal was removing the first ID because the link line/columns were the same for both,
  // fixed at title= argument position, and not at the \x position.
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[image-my-notindex-2-notindex-3]

\\Include[notindex]
`,
     'notindex.bigb': `= Notindex

\\Image[aa]{title=My \\x[notindex-2] \\x[notindex-3]}{external}

== Notindex 2

== Notindex 3
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:a[@href='notindex.html#image-my-notindex-2-notindex-3' and text()='Figure \"My notindex 2 notindex 3\"']",
      ],
    },
  }
)
assert_lib('image: dot added automatically between title and description if title does not end in punctuation',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[http://a]
{title=My title 1}
{description=My image 1.}

\\Image[http://a]
{title=My title 2.}
{description=My image 2.}

\\Image[http://a]
{title=My title 3?}
{description=My image 3.}

\\Image[http://a]
{title=My title 4!}
{description=My image 4.}

\\Image[http://a]
{title=My title 5 (2000)}
{description=My image 5.}

\\Image[http://a]
{title=My title with source 1}
{description=My image with source 1.}
{source=http://example.com}

\\Image[http://a]
{title=My title with source 2.}
{description=My image with source 2.}
{source=http://example.com}

\\Video[http://a]
{title=My title 1}
{description=My video 1.}

\\Video[http://a]
{title=My title 2.}
{description=My video 2.}

\`\`
f()
\`\`
{title=My title 1}
{description=My code 1.}

\`\`
f()
\`\`
{title=My title 2.}
{description=My code 2.}

\\Table[
| a
| b
]
{title=My title 1}
{description=My table 1.}

\\Table[
| a
| b
]
{title=My title 2.}
{description=My table 2.}

\\Q[To be]
{title=My title 1}
{description=My quote 1.}

\\Q[To be]
{title=My title 2.}
{description=My quote 2.}

\\Image[http://a]
{description=My image no title.}

\\Image[http://a]
{description=My image source no title.}
{source=http://example.com}
`
    },
    assert_xpath: {
      'index.html': [
        // TODO move sep . into title. This makes it more uniform with explicit punctuation in title.
        "//x:figcaption[text()='. My image 1.']//x:div[@class='title' and text()='My title 1']",
        "//x:figcaption[text()=' My image 2.']//x:div[@class='title' and text()='My title 2.']",
        "//x:figcaption[text()=' My image 3.']//x:div[@class='title' and text()='My title 3?']",
        "//x:figcaption[text()=' My image 4.']//x:div[@class='title' and text()='My title 4!']",
        "//x:figcaption[text()=' My image 5.']//x:div[@class='title' and text()='My title 5 (2000)']",
        "//x:figcaption[text()='. My video 1.']//x:div[@class='title' and text()='My title 1']",
        "//x:figcaption[text()=' My video 2.']//x:div[@class='title' and text()='My title 2.']",
        // TODO any way to test this properly? I would like something like:
        //"//x:figcaption[text()='. My title with source 2. . My image with source 2.']",
        // There are multiple text nodes because of the <a from source in the middle.
        "//x:figcaption//x:div[@class='title' and text()='My title with source 1']",
        "//x:figcaption//x:div[@class='title' and text()='My title with source 2.']",
        "//x:div[@class='caption' and text()='. My code 1.']//x:div[@class='title' and text()='My title 1']",
        "//x:div[@class='caption' and text()=' My code 2.']//x:div[@class='title' and text()='My title 2.']",
        "//x:div[@class='caption' and text()='. My table 1.']//x:div[@class='title' and text()='My title 1']",
        "//x:div[@class='caption' and text()=' My table 2.']//x:div[@class='title' and text()='My title 2.']",
        "//x:div[@class='caption' and text()='. My quote 1.']//x:div[@class='title' and text()='My title 1']",
        "//x:div[@class='caption' and text()=' My quote 2.']//x:div[@class='title' and text()='My title 2.']",
        "//x:figcaption[text()='My image no title.']",
        "//x:figcaption[text()='My image source no title. ']/x:a[@href='http://example.com']",
      ],
    },
  }
)
assert_lib_ast('image: escapes HTML correctly block',
  `\\Image["'\\<&]["'\\<&]{source="'\\<&}`,
  [
    a('Image', undefined, {
      source: [t(`"'<&`)],
      src: [t(`"'<&`)],
    }),
  ],
  {
    filesystem: { [`"'<&`]: '' },
    assert_xpath_stdout: [
      `//x:a[@href="${ourbigbook.RAW_PREFIX}/%22'%3C&"]//x:img[@src="${ourbigbook.RAW_PREFIX}/%22'%3C&" and @alt=concat('"', "'<&")]`,
      `//x:a[@href="%22'%3C&"]/x:b[text()=' Source']/x:span[@aria-hidden='true']`,
      `//x:figcaption/x:a[@href="${ourbigbook.FILE_PREFIX}/%22'%3C&.html"]/x:b[text()=' Details']`,
    ],
  },
)
assert_lib_ast('image: escapes HTML correctly inline',
  `\\image["'\\<]`,
  [
    a('P', [
      a('image', undefined, {
        src: [t(`"'<`)],
      }),
    ])
  ],
  {
    filesystem: { [`"'<`]: '' },
    assert_xpath_stdout: [
      `//x:a[@href="${ourbigbook.RAW_PREFIX}/%22'%3C"]//x:img[@src="${ourbigbook.RAW_PREFIX}/%22'%3C"]`,
    ],
  },
)
assert_lib_ast('image: escapes link argument HTML correctly block',
  `\\Image[http://example.com]{link="\\<}`,
  [
    a('Image', undefined, {
      link: [t('"<')],
      src: [t('http://example.com')],
    }),
  ],
  {
    filesystem: { '"<': '' },
    assert_xpath_stdout: [
      `//x:a[@href='%22%3C']//x:img[@src='http://example.com']`,
    ],
  },
)
assert_lib_ast('image: escapes link argument HTML correctly inline',
  `\\image[http://example.com]{link="\\<}`,
  [
    a('P', [
      a('image', undefined, {
        link: [t('"<')],
        src: [t('http://example.com')],
      }),
    ])
  ],
  {
    filesystem: { '"<': '' },
    assert_xpath_stdout: [
      `//x:a[@href='%22%3C']//x:img[@src='http://example.com']`,
    ],
  },
)
assert_lib_ast('video: escapes HTML correctly',
  `\\Video["\\<]{source="\\<}`,
  [
    a('Video', undefined, {
      source: [t('"<')],
      src: [t('"<')],
    }),
  ],
  {
    filesystem: { '"<': '' },
    assert_xpath_stdout: [
      `//x:video[@src='${ourbigbook.RAW_PREFIX}/%22%3C']`,
      `//x:a[@href='%22%3C']/x:b[text()=' Source']/x:span[@aria-hidden='true']`,
    ],
  },
)

// Escapes.
assert_lib_ast('escape backslash',            'a\\\\b\n', [a('P', [t('a\\b')])]);
assert_lib_ast('escape newline',              'a\\\nb\n', [a('P', [t('a\nb')])]);
assert_lib_ast('escape left square bracket',  'a\\[b\n',  [a('P', [t('a[b')])]);
assert_lib_ast('escape right square bracket', 'a\\]b\n',  [a('P', [t('a]b')])]);
assert_lib_ast('escape left curly brace',     'a\\{b\n',  [a('P', [t('a{b')])]);
assert_lib_ast('escape right curly brace',    'a\\}b\n',  [a('P', [t('a}b')])]);
assert_lib_ast('escape header id', `= tmp

\\x["'\\<>&]

== tmp 2
{id="'\\<>&}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//*[@id=concat('\"', \"'<>&\")]",
    ],
  }
)

// Positional arguments.
// Has no content argument.
assert_lib_ast('p with no content argument', '\\P\n', [a('P')]);
assert_lib_ast('table with no content argument', '\\Table\n', [a('Table')]);
// Has empty content argument.
assert_lib_ast('p with empty content argument', '\\P[]\n', [a('P', [])]);

// Named arguments.
assert_lib_ast('p with id before', '\\P{id=ab}[cd]\n',
  [a('P', [t('cd')], {id: [t('ab')]})]);
assert_lib_ast('p with id after', '\\P[cd]{id=ab}\n',
  [a('P', [t('cd')], {id: [t('ab')]})]);
// https://github.com/ourbigbook/ourbigbook/issues/101
assert_lib_error('named argument given multiple times',
  '\\P[ab]{id=cd}{id=ef}', 1, 14);
assert_lib_error(
  'non-empty named argument without = is an error',
  `= Toplevel

\\P{id ab}[cd]
`,
  3, 6, 'index.bigb',
  {
    input_path_noext: 'index',
  }
)
assert_lib_error(
  'named argument: open bracket at end of file fails gracefully',
  '\\P[ab]{',
  1, 7, 'notindex.bigb',
  {
    input_path_noext: 'notindex',
  }
)
assert_lib_ast('empty named argument without = is allowed',
  '\\Image[img.png]{description=}{external}\n',
  [a('Image', undefined, {
    src: [t('img.png')],
    description: [],
  })]
)
assert_lib_error(
  'named argument: positive_nonzero_integer fails gracefully if not an integer',
  '\\Image[http://example.com]\n{height=asdf}',
  2, 1, 'notindex.bigb',
  { input_path_noext: 'notindex', }
)
assert_lib_error(
  'named argument: positive_nonzero_integer fails gracefully if it contains a link',
  '\\Image[http://example.com]\n{height=600 http://example.com}',
  2, 1, 'notindex.bigb',
  { input_path_noext: 'notindex', }
)

// Newline after close.
assert_lib_ast('text after block element',
  `a

\\C[
b
c
]
d

e
`,
[
  a('P', [t('a')]),
  a('P', [
    a('C', [
      t('b'),
      a('br'),
      t('c'),
    ]),
    t('d'),
  ]),
  a('P', [t('e')]),
]
)
assert_lib_ast('macro after block element',
  `a

\\C[
b
c
]
\\c[d]

e
`,
[
  a('P', [t('a')]),
  a('P', [
    a('C', [
      t('b'),
      a('br'),
      t('c'),
    ]),
    a('c', [t('d')]),
  ]),
  a('P', [t('e')]),
]
)

// Literal arguments.
assert_lib_ast('literal argument code inline',
  '\\c[[\\ab[cd]{ef}]]\n',
  [a('P', [a('c', [t('\\ab[cd]{ef}')])])],
)
assert_lib_ast('literal argument code block',
  `a

\\C[[
\\[]{}
\\[]{}
]]

d
`,
[
  a('P', [t('a')]),
  a('C', [t('\\[]{}\n\\[]{}')]),
  a('P', [t('d')]),
],
)
assert_lib_ast('non-literal argument leading and trailing newline get removed',
  `\\P[
a
b
]
`,
  [a('P', [
    t('a'),
    a('br'),
    t('b')
  ])],
)
assert_lib_ast('literal argument leading and trailing newlines get removed',
  `\\P[[
a
b
]]
`,
  [a('P', [t('a\nb')])],
)
assert_lib_ast('literal argument leading and trailing newlines get removed but not the second one',
  `\\P[[

a
b

]]
`,
  [a('P', [t('\na\nb\n')])],
)
assert_lib_ast('literal agument escape leading open no escape',
  '\\c[[\\ab]]\n',
  [a('P', [a('c', [t('\\ab')])])],
)
assert_lib_ast('literal agument escape leading open one backslash',
  '\\c[[\\[ab]]\n',
  [a('P', [a('c', [t('[ab')])])],
)
assert_lib_ast('literal agument escape leading open two backslashes',
  '\\c[[\\\\[ab]]\n',
  [a('P', [a('c', [t('\\[ab')])])],
)
assert_lib_ast('literal agument escape trailing close no escape',
  '\\c[[\\]]\n',
  [a('P', [a('c', [t('\\')])])],
)
assert_lib_ast('literal agument escape trailing one backslash',
  '\\c[[\\]]]\n',
  [a('P', [a('c', [t(']')])])],
)
assert_lib_ast('literal agument escape trailing two backslashes',
  '\\c[[\\\\]]]\n',
  [a('P', [a('c', [t('\\]')])])],
)

// Newline between arguments.
const newline_between_arguments_expect = [
  a('C', [t('ab')], {id: [t('cd')]}),
];
assert_lib_ast('not literal argument with argument after newline',
  `\\C[
ab
]
{id=cd}
`,
  newline_between_arguments_expect
)
assert_lib_ast('yes literal argument with argument after newline',
  `\\C[[
ab
]]
{id=cd}
`,
  newline_between_arguments_expect
)
assert_lib_ast('yes shorthand literal argument with argument after newline',
  `\`\`
ab
\`\`
{id=cd}
`,
  newline_between_arguments_expect
)

// Links.
// \a
assert_lib_error('link: href cannot be empty', '\\a[]\n', 1, 3)
assert_lib_error('image: src cannot be empty block', '\\Image[]\n', 1, 7)
assert_lib_error('image: src cannot be empty inline', '\\image[]\n', 1, 7)
assert_lib_error('video: src cannot be empty inline', '\\Video[]\n', 1, 7)
assert_lib_ast('link: simple to external URL',
  'a \\a[http://example.com][example link] b\n',
  [
    a('P', [
      t('a '),
      a('a', [t('example link')], {'href': [t('http://example.com')]}),
      t(' b'),
    ]),
  ]
)
assert_lib_ast('link: auto sane',
  'a \\a[http://example.com] b\n',
  [
    a('P', [
      t('a '),
      a('a', undefined, {'href': [t('http://example.com')]}),
      t(' b'),
    ]),
  ]
)
assert_lib_ast('link: auto shorthand space start and end',
  'a http://example.com b\n',
  [
    a('P', [
      t('a '),
      a('a', undefined, {'href': [t('http://example.com')]}),
      t(' b'),
    ]),
  ]
)
assert_lib_ast('link: simple to local file that exists',
  'a \\a[local-path.txt] b\n',
  [
    a('P', [
      t('a '),
      a('a', undefined, {'href': [t('local-path.txt')]}),
      t(' b'),
    ]),
  ],
  { filesystem: { 'local-path.txt': '' } }
)
assert_lib('link: simple to local file that does not exist gives an error without external',
  {
    filesystem: {
      'index.bigb': `= Toplevel

a \\a[local-path.txt] b
`,
    },
    convert_dir: true,
    assert_check_db_errors: 1,
  }
)
assert_lib_stdin('link: simple to local file that does not exist does not give an error with external',
  'a \\a[local-path.txt]{external} b\n',
)
assert_lib_ast('link: auto shorthand start end document',
  'http://example.com',
  [a('P', [a('a', undefined, {'href': [t('http://example.com')]})])],
)
assert_lib_ast('link: auto shorthand start end square brackets',
  '\\P[http://example.com]\n',
  [a('P', [a('a', undefined, {'href': [t('http://example.com')]})])],
)
assert_lib_ast('link: auto shorthand with alpha character before it',
  'ahttp://example.com',
  [a('P', [
    t('a'),
    a('a', undefined, {'href': [t('http://example.com')]})
  ])]
)
assert_lib_ast('link: auto shorthand with literal square brackets around it',
  '\\[http://example.com\\]\n',
  [a('P', [
    t('['),
    a('a', undefined, {'href': [t('http://example.com]')]})
  ])]
)
assert_lib_ast('link: auto shorthand can be escaped with a backslash',
  '\\http://example.com\n',
  [a('P', [t('http://example.com')])],
)
assert_lib_ast('link: auto shorthand is not a link if the domain is empty at eof',
  'http://\n',
  [a('P', [t('http://')])],
)
assert_lib_ast('link: auto shorthand is not a link if the domain is empty at space',
  'http:// a\n',
  [a('P', [t('http:// a')])],
)
assert_lib_ast('link: auto shorthand start end named argument',
  '\\Image[aaa.jpg]{description=http://example.com}\n',
  [a('Image', undefined, {
    description: [a('a', undefined, {'href': [t('http://example.com')]})],
    src: [t('aaa.jpg')],
  })],
  { filesystem: { 'aaa.jpg': '' } }
)
assert_lib_ast('link: auto shorthand start end named argument',
  '\\Image[aaa.jpg]{source=http://example.com}\n',
  [a('Image', undefined, {
    source: [t('http://example.com')],
    src: [t('aaa.jpg')],
  })],
  { filesystem: { 'aaa.jpg': '' } }
)
assert_lib_ast('link: auto shorthand newline',
  `a

http://example.com

b
`,
  [
    a('P', [t('a')]),
    a('P', [a('a', undefined, {'href': [t('http://example.com')]})]),
    a('P', [t('b')]),
  ]
)
assert_lib_ast('link: shorthand with custom body no newline',
  'http://example.com[aa]',
  [
    a('P', [
      a('a', [t('aa')], {'href': [t('http://example.com')]}),
    ]),
  ]
)
assert_lib_ast('link: shorthand with custom body with newline',
  'http://example.com\n[aa]',
  [
    a('P', [
      a('a', [t('aa')], {'href': [t('http://example.com')]}),
    ]),
  ]
)
assert_lib_ast('link: auto end in space',
  `a http://example.com b`,
  [
    a('P', [
      t('a '),
      a('a', undefined, {'href': [t('http://example.com')]}),
      t(' b'),
    ])
  ]
)
assert_lib_ast('link: auto end in square bracket',
  `\\P[a http://example.com]`,
  [
    a('P', [
      t('a '),
      a('a', undefined, {'href': [t('http://example.com')]}),
    ])
  ]
)
assert_lib_ast('link: auto containing escapes',
  `\\P[a http://example.com\\]a\\}b\\\\c\\ d&Á%C3%81]`,
  [
    a('P', [
      t('a '),
      a('a', undefined, {'href': [t('http://example.com]a}b\\c d&Á%C3%81')]}),
    ])
  ],
  {
    assert_xpath_stdout: [
      "//x:a[@href='http://example.com%5Da%7Db%5Cc%20d&%C3%81%C3%81']",
    ],
  }
)
assert_lib_ast('link: auto sane http https removal',
  '\\a[http://example.com] \\a[https://example.com] \\a[ftp://example.com]',
  [
    a('P', [
      a('a', undefined, {'href': [t('http://example.com')]}),
      t(' '),
      a('a', undefined, {'href': [t('https://example.com')]}),
      t(' '),
      a('a', undefined, {'href': [t('ftp://example.com')]}),
    ]),
  ],
  {
    assert_xpath_stdout: [
      "//x:a[@href='http://example.com' and text()='example.com']",
      "//x:a[@href='https://example.com' and text()='example.com']",
      "//x:a[@href='ftp://example.com' and text()='ftp://example.com']",
    ]
  }
)
assert_lib_ast('link: auto shorthand http https removal',
  'http://example.com https://example.com',
  [
    a('P', [
      a('a', undefined, {'href': [t('http://example.com')]}),
      t(' '),
      a('a', undefined, {'href': [t('https://example.com')]}),
    ]),
  ],
  {
    assert_xpath_stdout: [
      "//x:a[@href='http://example.com' and text()='example.com']",
      "//x:a[@href='https://example.com' and text()='example.com']",
    ]
  }
)
assert_lib('link: xss_safe neutralizes script URL schemes in web mode', {
  stdin: [
    '\\a[javascript://%0a][script]',
    '\\a[JaVaScRiPt:][mixed]{external}',
    '\\a[vbscript://][legacy]',
    '\\a[https://example.com/javascript:][safe]',
  ].join(' '),
  convert_opts: { webMode: true, xss_safe: true },
  assert_xpath_stdout: [
    "//x:a[@href='#' and text()='script']",
    "//x:a[@href='#' and text()='mixed']",
    "//x:a[@href='#' and text()='legacy']",
    "//x:a[@href='https://example.com/javascript:' and text()='safe']",
  ],
})
assert_lib_ast('link: xss: content and href',
  `\\a[ab&\\<>"'cd][ef&\\<>"'gh]{external}\n`,
  undefined,
  {
    assert_xpath_stdout: [
      `//x:a[@href=concat('ab&%3C%3E%22', "'", 'cd') and text()=concat('ef&<>"', "'", 'gh')]`,
    ]
  }
)
assert_lib(
  'link: relative reference to nonexistent file leads to failure in image',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[i-dont-exist]
`,
    },
    convert_dir: true,
    assert_check_db_errors: 1,
  }
)
assert_lib(
  'link: relative reference to existent file does not lead to failure in link',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[i-exist]
`,
      'i-exist': '',
    },
    convert_dir: true,
  }
)
assert_lib(
  'link: relative reference to existent file does not lead to failure in image',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[i-exist]
`,
      'i-exist': '',
    },
    convert_dir: true,
  }
)
assert_lib(
  'link: external prevents existence checks in link',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\a[i-dont-exist]{external}
`,
    },
    convert_dir: true,
  }
)
assert_lib(
  'link: external prevents existence checks in block image',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[i-dont-exist]{external}
`,
    },
    convert_dir: true,
  }
)
assert_lib(
  'link: external prevents existence checks in inline image',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\image[i-dont-exist]{external}
`,
    },
    convert_dir: true,
  }
)
assert_lib(
  'link: existence checks are skipped when media provider converts them to absolute url',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[i-dont-exist]
`,
    },
    convert_dir: true,
    convert_opts: {
      ourbigbook_json: {
        "media-providers": {
          "github": {
            "default-for": ["image"],
            "remote": "cirosantilli/media"
          },
        }
      },
    }
  }
)
assert_lib(
  'link: relative links and images are corrected for different output paths with scope and split-headers',
  {
    convert_opts: {
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
\\Include[subdir/not-index]

== h2
{scope}

=== h3

\\a[i-exist][h3 i-exist]

\\Image[i-exist][h3 i-exist img]

\\Video[i-exist][h3 i-exist video]

\\a[subdir/i-exist-subdir][h3 i-exist-subdir]

\\a[https://cirosantilli.com][h3 abs]

\\a[file:///etc/fstab][h3 file:///etc/fstab]
`,
      'subdir/index.bigb': `= Subdir

\\a[../i-exist][subdir i-exist]

\\a[/i-exist][subdir /i-exist]

\\a[/i-dont-exist][subdir /i-dont-exist external]{external}

\\a[i-exist-subdir][subdir i-exist-subdir]

== subdir h2
{scope}

=== subdir h3

\\a[../i-exist][subdir h3 i-exist]

\\a[/i-exist][subdir h3 /i-exist]

\\a[/i-dont-exist][subdir h3 /i-dont-exist external]{external}

\\a[i-exist-subdir][subdir h3 i-exist-subdir]
`,
      'subdir/not-index.bigb': `= Subdir Not Index

\\a[../i-exist][subdir not index i-exist]

\\a[i-exist-subdir][subdir not index i-exist-subdir]
`,
      'i-exist': ``,
      'subdir/i-exist-subdir': ``,
    },
    assert_xpath: {
      // TODO patch test system to make work.
      //[`${ourbigbook.RAW_PREFIX}/i-exist`]: [],
      //[`${ourbigbook.RAW_PREFIX}/subdir/i-exist`]: [],
      'index.html': [
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/i-exist' and text()='h3 i-exist']`,
        `//x:img[@src='${ourbigbook.RAW_PREFIX}/i-exist' and @alt='h3 i-exist img']`,
        `//x:video[@src='${ourbigbook.RAW_PREFIX}/i-exist' and @alt='h3 i-exist video']`,
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/subdir/i-exist-subdir' and text()='h3 i-exist-subdir']`,
        `//x:a[@href='https://cirosantilli.com' and text()='h3 abs']`,
      ],
      'h2/h3.html': [
        `//x:a[@href='../${ourbigbook.RAW_PREFIX}/i-exist' and text()='h3 i-exist']`,
        `//x:a[@href='file:///etc/fstab' and text()='h3 file:///etc/fstab']`,
        `//x:img[@src='../${ourbigbook.RAW_PREFIX}/i-exist' and @alt='h3 i-exist img']`,
        `//x:video[@src='../${ourbigbook.RAW_PREFIX}/i-exist' and @alt='h3 i-exist video']`,
        `//x:a[@href='https://cirosantilli.com' and text()='h3 abs']`,
      ],
      'subdir.html': [
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/i-exist' and text()='subdir i-exist']`,
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/i-exist' and text()='subdir /i-exist']`,
        `//x:a[@href='/i-dont-exist' and text()='subdir /i-dont-exist external']`,
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/subdir/i-exist-subdir' and text()='subdir i-exist-subdir']`,
      ],
      'subdir/subdir-h2/subdir-h3.html': [
        `//x:a[@href='../../${ourbigbook.RAW_PREFIX}/i-exist' and text()='subdir h3 i-exist']`,
        `//x:a[@href='../../${ourbigbook.RAW_PREFIX}/i-exist' and text()='subdir h3 /i-exist']`,
        `//x:a[@href='/i-dont-exist' and text()='subdir h3 /i-dont-exist external']`,
        `//x:a[@href='../../${ourbigbook.RAW_PREFIX}/subdir/i-exist-subdir' and text()='subdir h3 i-exist-subdir']`,
      ],
      'subdir/not-index.html': [
        `//x:a[@href='../${ourbigbook.RAW_PREFIX}/i-exist' and text()='subdir not index i-exist']`,
        `//x:a[@href='../${ourbigbook.RAW_PREFIX}/subdir/i-exist-subdir' and text()='subdir not index i-exist-subdir']`,
      ],
    },
  }
)

// Forbidden nestings
assert_lib_error('nest: a inside a gives an error explicit',
  // Invalid HTML
  '\\a[http://example2.com][\\a[http://example1.com][example1.com]]\n',
  1,
  // This points to the '\\' in the second \\a
  25,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: a inside x content gives an error explicit',
  // Invalid HTML
  `= Toplevel

\\x[not-toplevel][\\a[http://example2.com]]

== Not toplevel
`,
  3,
  // This points to the '\\' in the \\a
  18,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: x inside a content gives an error explicit',
  // Invalid HTML
  `= Toplevel

\\a[http://example2.com][\\x[not-toplevel]

== Not toplevel
`,
  3,
  // This points to the '\\' in the \\x
  24,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: x inside x content gives an error explicit',
  // Invalid HTML
  `= Toplevel

\\x[not-toplevel][\\x[not-toplevel]

== Not toplevel
`,
  3,
  // This points to the '\\' in the \\x
  17,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: a inside a gives an error implicit',
  // Invalid HTML
  '\\a[http://example2.com][http://example1.com]{external}\n',
  1,
  // This points to the 'h' in "http://example1.com"
  25,
  undefined, { convert_opts: { render: false } }
)
assert_lib_stdin('nest: a inside H content renders as text without link explicit',
  `\\H[1][asdf \\a[http://example.com][my content]]

\\x[asdf-my-content]
`,
  {
    assert_xpath_stdout: [
      // This has no use case, perhaps we should lint it out,
      // as the href example.com is never used anywhere when content is there.
      xpath_header(1, '', "x:a[@href='' and text()='asdf my content']"),
    ],
  }
)
assert_lib_stdin('nest: a inside H content renders as text without link implicit',
  `\\H[1][asdf http://example.com]

\\x[asdf-http-example-com]
`,
  {
    assert_xpath_stdout: [
      // We could be strict and forbid this forcing users to escape the link instead \http
      // But let's not be a pain, just let people write what they want and
      // make it automatically work for them.
      xpath_header(1, '', "x:a[@href='' and text()='asdf http://example.com']"),
    ],
  }
)
assert_lib_stdin('nest: a inside Image title renders as link',
  `\\Image[aa]{title=https://example.com}{external}
`,
  {
    assert_xpath_stdout: [
      "//x:figcaption//x:div[@class='title']/x:a[@href='https://example.com' and text()='example.com']",
    ],
  }
)
assert_lib_stdin('nest: x inside Image title renders as link',
  `= Toplevel

== H2

\\Image[aa]{title=My <h2>}{external}
`,
  {
    assert_xpath_stdout: [
      "//x:figcaption//x:div[@class='title']/x:a[@href='#h2' and text()='h2']",
    ],
  }
)
assert_lib_stdin('nest: a inside quotation title renders as link',
  `\\Q[My quote]{title=https://example.com}
`,
  {
    assert_xpath_stdout: [
      "//x:div[@id='quote-https-example-com']//x:div[@class='caption']//x:div[@class='title']/x:a[@href='https://example.com' and text()='example.com']",
    ],
  }
)
assert_lib_stdin('nest: a inside table title renders as link',
  `\\Table{title=https://example.com}
[
| 00
]
`,
  {
    assert_xpath_stdout: [
      "//x:div[@id='table-https-example-com']//x:div[@class='caption']//x:div[@class='title']/x:a[@href='https://example.com' and text()='example.com']",
    ],
  }
)
assert_lib_stdin('nest: a inside code title renders as link',
  `\`\`
aa
\`\`
{title=\\a[https://example.com]}
`,
  {
    assert_xpath_stdout: [
      "//x:div[@class='code']//x:div[@class='caption']//x:div[@class='title']/x:a[@href='https://example.com' and text()='example.com']",
    ],
  }
)
assert_lib_stdin('nest: a inside H child parent link renders as text only',
  `= Toplevel

== asdf http://example.com

=== qwer
`,
  {
    assert_xpath_stdout: [
      xpath_header(2, 'asdf-http-example-com', "x:a[@href='#asdf-http-example-com' and text()='asdf http://example.com']"),
      xpath_header_parent(3, 'qwer', '#asdf-http-example-com', 'asdf http://example.com'),
    ],
  }
)
assert_lib_stdin('nest: x inside H title renders as text without link with content and no magic',
  `= asdf \\x[qwer][my h2]

\\x[asdf-my-h2]

== qwer
`,
  {
    assert_xpath_stdout: [
      xpath_header(1, '', "x:a[@href='' and text()='asdf my h2']"),
    ],
  }
)
assert_lib_stdin('nest: x inside H child parent link renders as text only',
  `= Toplevel

== asdf \\x[qwer][my h2]

=== qwer
`,
  {
    assert_xpath_stdout: [
      xpath_header(2, 'asdf-my-h2', "x:a[@href='#asdf-my-h2' and text()='asdf my h2']"),
      xpath_header_parent(3, 'qwer', '#asdf-my-h2', 'asdf my h2'),
    ],
  }
)
assert_lib_stdin('nest: x inside H title renders as text without link without content and no magic',
  `= asdf \\x[qwer]

\\x[asdf-qwer]

== My h2
{id=qwer}
`,
  {
    assert_xpath_stdout: [
      xpath_header(1, '', "x:a[@href='' and text()='asdf qwer']"),
    ],
  }
)
assert_lib_stdin('nest: x inside H title renders as text without link magic',
  `= asdf <my dogs> qwer

\\x[asdf-my-dogs-qwer]

== My dog
`,
  {
    assert_xpath_stdout: [
      xpath_header(1, '', "x:a[@href='' and text()='asdf my dogs qwer']"),
    ],
  }
)
assert_lib('nest: x inside H with child to non descendant synonym does not blow up',
  // Talk about specific reproduction conditions!
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'notindex.bigb': `= Notindex

== <Notindex2 h2 syn> 2

=== Notindex2 h3
`,
      'notindex2.bigb': `= Notindex2

== Notindex2 h2

= Notindex2 h2 syn
{synonym}
`,
    },
    convert_dir: true,
  }
)
assert_lib_error('nest: H inside H gives and error',
  `= \\H[2]
`,
  1, 3, 'index.bigb',
  {
    convert_opts: { render: false },
    input_path_noext: 'index',
  }
)
assert_lib_error('nest: Video inside a gives an error',
  // Invalid HTML, <video> is interactive when controls is given which we do.
  // And is shorthand for YouTube videos too, so just forbid it as well.
  '\\a[http://example2.com][\\Video[http://example1.com]]{external}\n',
  1,
  // This points to the '\\' of \\Video
  25,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: Video inside H gives an error',
  // Invalid HTML, <video> is interactive and we put <h> contents inside <a>.
  '= a \\Video[http://example.com]\n',
  1,
  5,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: Image inside a gives an error',
  // This could be allowed, but then we'd need to worry about not creating sublinks on
  // all of: link to image, {source=, {link= so we're just blocking it for now as there isn't
  // much of a use case, especially given that {link already exists.
  `\\a[http://mylink.com][\\Image[http://myimg.com]]`,
  1,
  // Points to '\\' in '\\Image'
  23,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: text inside Ul gives an error',
  `\\Ul[asdf]`,
  1,
  // Points to 'a' in 'asdf'
  5,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: non-L inside Ul gives an error',
  `\\Ul[\\Q[asdf]]`,
  1,
  // Points to \ in '\Q'
  5,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: non-L inside Ol gives an error',
  `\\Ol[\\Q[asdf]]`,
  1,
  // Points to \ in \Q
  5,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: text inside Table gives an error',
  `\\Table[asdf]`,
  1,
  // Points to 'a' in 'asdf'
  8,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: non-Tr inside Table gives an error',
  `\\Table[\\Q[asdf]]`,
  1,
  // Points to \ in \Q
  8,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: text inside Tr gives an error',
  `\\Table[\\Tr[asdf]]`,
  1,
  // Points to 'a' in 'asdf'
  12,
  undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: non-Td non-Th inside Tr gives an error',
  `\\Table[\\Tr[\\Q[asdf]]]`,
  1,
  // Points to \ in \Q
  12 ,
  undefined, { convert_opts: { render: false } }
)
assert_lib_ast('nest: image inside a is allowed and does not create nested a',
  `\\a[http://mylink.com][\\image[http://myimg.com]]`,
  undefined,
  {
    assert_xpath_stdout: [
      `//x:a[@href='http://mylink.com']//x:img[@src='http://myimg.com']`,
    ],
    assert_not_xpath_stdout: [
      `//x:a[@href='http://myimg.com']`,
    ],
  },
)
assert_lib_error('nest: Image inside H gives an error',
  // We add div and other block stuff to block images, which is invalid HTML.
  '= a \\Image[http://example.com]\n',
  1, 5, undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: image inside H gives an error',
  // Valid HTML, but feels like a bad idea, especially for web, as it would generate
  // extra requests on places like indices and ToC, where it is not expected.
  '= a \\image[http://example.com]\n',
  1, 5, undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: any block macro inside H gives an error explicit',
  '= a \\Hr\n',
  1, 5, undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: any block macro inside H gives an error implicit paragraph',
  '\\H[1][a\n\nb]',
  1, 7, undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: br inside H gives an error',
  '= a \\br b',
  1, 5, undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: inline macros can only contain inline macros explicit',
  '\\i[ab \\Hr cd]\n',
  1, 7, undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: inline macros can only contain inline macros implicit paragraph',
  '\\i[ab \\Hr cd]\n',
  1, 7, undefined, { convert_opts: { render: false } }
)
assert_lib_error('nest: header source cannot contain newlines',
  // While this could be allowed in principle, it requires better implementation on web
  // to avoid serious issues related to title splitting. So let's just forbid for now.
  '= a `b\nc` d',
  1, 7, undefined, { convert_opts: { render: false } }
)

// Line break and Horizontal lines
// \br, \Hr
assert_lib_error('br: empty argument must be empty',
  `\\br[a]
`, 1, 5);
assert_lib_error('Hr: empty argument must be empty',
  `\\Hr[a]
`, 1, 5);

// Internal links
// \x
assert_lib_ast('x: internal link simple',
  `= My header

\\x[my-header][link body]
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('My header')],
    }),
    a('P', [
      a('x', undefined, {
        content: [t('link body')],
        href: [t('my-header')],
      }),
    ]),
  ],
)
assert_lib_ast('x: internal link full boolean style without value',
  `= My header

\\x[my-header]{full}
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('My header')],
    }),
    a('P', [
      a('x', undefined, {
        full: [],
        href: [t('my-header')],
      }),
    ]),
  ]
)
assert_lib_ast('x: internal link full boolean style with value 0',
  `= abc

\\x[abc]{full=0}
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('abc')],
    }),
    a('P', [
      a('x', undefined, {
        full: [t('0')],
        href: [t('abc')],
      }),
    ]),
  ]
)
assert_lib_ast('x: internal link full boolean style with value 1',
  `= abc

\\x[abc]{full=1}
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('abc')],
    }),
    a('P', [
      a('x', undefined, {
        full: [t('1')],
        href: [t('abc')],
      }),
    ]),
  ]
)
assert_lib_error('x: internal link full boolean style with invalid value 2',
  `= abc

\\x[abc]{full=2}
`, 3, 8);
assert_lib_error('x: internal link full boolean style with invalid value true',
  `= abc

\\x[abc]{full=true}
`, 3, 8);
assert_lib_stdin('x: internal link to image',
  `\\Image[ab]{id=cd}{title=ef}

\\x[cd]
`, { filesystem: { ab: '' } });
assert_lib_stdin('x: internal link without content nor target title style full',
  `\\Image[ab]{id=cd}

\\x[cd]
`, { filesystem: { ab: '' } });
assert_lib_error('x: internal link undefined fails gracefully', '\\x[ab]', 1, 3);
assert_lib_error('x: internal link with child to undefined id fails gracefully',
  `= h1

\\x[ab]
`, 3, 3, undefined, {toplevel: true});
assert_lib_error('x: using a disabled macro argument fails gracefully',
  `= h1

\\x[h1]{child}
`, 3, 7, undefined, {toplevel: true});
// https://docs.ourbigbook.com#order-of-reported-errors
assert_lib_error('x: internal link undefined errors show after other errors',
  `= a

\\x[b]

\`\`
== b
`, 5, 1);
assert_lib_error('x: internal link full and ref are incompatible',
  `= abc

\\x[abc]{full}{ref}
`, 3, 1);
assert_lib_error('x: internal link content and full are incompatible',
  `= abc

\\x[abc][def]{full}
`, 3, 1);
describe('reference popovers', function () {
  it('initializes once, toggles, preserves modifier clicks and positions within the viewport', function () {
    // Run the browser module with a small DOM double; no bundled/dist copy is
    // involved, and no browser dependency is required by the normal test suite.
    const init = require('vm').runInNewContext(
      fs.readFileSync(path.join(__dirname, 'ourbigbook_runtime.js'), 'utf8')
        .replace(/^export /gm, '') + '\ninitReferencePopovers',
      { require },
    )
    class Element {
      constructor() { this.listeners = {}; this.attrs = {}; this.style = {} }
      addEventListener(type, callback) { (this.listeners[type] ||= new Set()).add(callback) }
      removeEventListener(type, callback) { this.listeners[type]?.delete(callback) }
      setAttribute(key, value) { this.attrs[key] = value }
      dispatch(type, event={}) { for (const listener of this.listeners[type] || []) listener(event) }
      focus() { this.focused = true }
      matches(selector) { return selector === ':popover-open' && this.open }
      showPopover() { this.open = true; this.dispatch('toggle') }
      hidePopover() { this.open = false; this.dispatch('toggle') }
      querySelectorAll() { return [] }
    }
    const doc = new Element()
    const win = new Element()
    doc.defaultView = win
    win.HTMLElement = Element
    doc.documentElement = { clientWidth: 320, clientHeight: 240 }
    const trigger = new Element()
    trigger.getBoundingClientRect = () => ({ left: 290, top: 220, bottom: 235 })
    const popup = new Element()
    popup.getBoundingClientRect = () => ({ width: 200, height: 100 })
    popup.ownerDocument = doc
    const root = new Element()
    root.appendChild = elem => { assert.strictEqual(elem, popup); root.appendCount = (root.appendCount || 0) + 1 }
    trigger.closest = () => root
    trigger.nextElementSibling = {
      matches: selector => selector === 'template.ref-content',
      content: { firstElementChild: { cloneNode: () => popup } },
    }
    doc.querySelectorAll = () => [trigger]
    init(doc)
    init(doc)
    assert.strictEqual(trigger.listeners.click.size, 1)
    const click = (overrides={}) => {
      const event = { button: 0, detail: 1, preventDefault() { this.defaultPrevented = true }, ...overrides }
      trigger.dispatch('click', event)
      return event
    }
    assert(!click({ ctrlKey: true }).defaultPrevented)
    assert(!click({ metaKey: true }).defaultPrevented)
    assert(!click({ shiftKey: true }).defaultPrevented)
    assert(!click({ button: 1 }).defaultPrevented)
    assert(!popup.open)
    assert(click().defaultPrevented)
    assert(popup.open)
    assert(popup.focused)
    assert.strictEqual(trigger.attrs['aria-expanded'], 'true')
    assert.strictEqual(popup.style.left, '112px')
    assert.strictEqual(popup.style.top, '114px')
    trigger.dispatch('pointerdown')
    popup.hidePopover() // Native light-dismiss precedes the click event.
    click()
    assert(!popup.open, 'must not reopen on the same click')
    assert.strictEqual(trigger.attrs['aria-expanded'], 'false')
    assert.strictEqual(doc.listeners.scroll.size, 0)
    assert.strictEqual(win.listeners.resize.size, 0)
    click({ detail: 0 }) // Keyboard activation has no pointerdown.
    assert(popup.open)
    assert.strictEqual(root.appendCount, 1, 'reuse the popup')
    popup.hidePopover() // Native Escape/outside dismissal updates accessibility.
    assert.strictEqual(trigger.attrs['aria-expanded'], 'false')
  })

  for (const webMode of [false, true]) {
    it(`renders rich content and a default target link (webMode=${webMode})`, async function () {
      const extra = {}
      const html = await ourbigbook.convert(String.raw`= My \b[target]

Before \x[my-target][See \a[https://example.com][this] and <my target>.]{ref} after.

Before \a[https://example.com][\P[Read \b[this] and \a[https://other.example][another source].]\P[Second paragraph.]]{ref} after.
`, { body_only: true, webMode }, extra)
      assert.deepStrictEqual(extra.errors, [])
      assert_xpath('//x:a[@class="ref-trigger"]/x:sup[@class="ref"]', html, { count: 2 })
      assert_xpath('//x:a//x:a', html, { count: 0 })
      // Templates are inert document fragments, not ordinary DOM children.
      const parse5 = require('parse5')
      const templates = []
      function visit(node) {
        if (node.tagName === 'template') templates.push(parse5.serialize(node.content))
        for (const child of node.childNodes || []) visit(child)
      }
      visit(parse5.parseFragment(html))
      assert.strictEqual(templates.length, 2)
      assert_xpath('//x:div[@role="dialog"]/x:a[1]/x:b[text()="target"]', templates[0])
      assert_xpath('//x:a[@href="https://example.com" and text()="this"]', templates[0])
      assert_xpath('//x:div/x:a[@href="https://example.com" and text()="https://example.com"]', templates[1])
      assert_xpath('//x:div[@class="p"]/x:b[text()="this"]', templates[1])
      assert_xpath('//x:a[@href="https://other.example" and text()="another source"]', templates[1])
      assert(templates[0].includes('</a>. See '))
      assert(templates[1].includes('</a>. <div'))
      for (const content of templates) assert_xpath('//x:a//x:a', content, { count: 0 })
    })
  }

  it('supports implicit paragraphs, lists, nested references and topic targets', async function () {
    const extra = {}
    const html = await ourbigbook.convert(String.raw`\a[https://example.com][First paragraph.

* A \x[Topic][Nested note]{topic}{ref}
* Another item
]{ref}`, { body_only: true }, extra)
    assert.deepStrictEqual(extra.errors, [])
    assert(html.includes('<div class="p"'))
    assert(html.includes('<ul'))
    assert.strictEqual((html.match(/class="ref-content"/g) || []).length, 2)
    assert(html.includes('href="https://ourbigbook.com/-/topic/topic">Topic</a>. Nested note'))
  })
})
assert_lib_ast('ref: missing or empty content keeps direct navigation',
  '= Target\n\n\\a[https://example.com]{ref} \\a[https://example.com][]{ref} \\a[https://example.com][\\Comment[hidden]]{ref} \\x[target]{ref} \\x[target][]{ref}',
  undefined,
  {
    assert_xpath_stdout: ['(//x:a[@href="https://example.com"]/x:sup)[1]', '(//x:a[@href=""]/x:sup)[1]'],
    assert_not_xpath_stdout: ['//x:template', '//x:a[@class="ref-trigger"]'],
  },
)
assert_lib_error('ref: disabled references still forbid nested links',
  '\\a[https://example.com][\\a[https://other.example]]{ref=0}', 1, 25,
)
assert_lib_error('x: internal link full and c are incompatible',
  `= abc

\\x[abc]{c}{full}
`, 3, 1);
assert_lib_error('x: internal link full and p are incompatible',
  `= abc

\\x[abc]{p}{full}
`, 3, 1);
assert_lib('x: internal link to non-included toplevel header in another file',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[another-file]
`,
      'notindex.bigb': `= Notindex

\\x[another-file]
`,
      'another-file.bigb': '= Another file',
    },
    assert_xpath: {
      'notindex.html': [
        "//x:a[@href='another-file.html' and text()='another file']",
      ]
    },
  },
)
assert_lib('x: to toplevel home and synthetic synonym',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      'index.bigb': `= My toplevel

<>{id=toplevel-to-toplevel-empty}

<My toplevel>{id=toplevel-to-toplevel-nonempty}

<Notindex>

\\Include[notindex]

= Toplevel 2
{parent=}

<>{id=toplevel-2-to-toplevel-empty}

<My toplevel>{id=toplevel-2-to-toplevel-nonempty}
`,
      'notindex.bigb': `= Notindex
{tag=}

<>{id=notindex-to-toplevel-empty}

<My toplevel>{id=notindex-to-toplevel-nonempty}
`,
    },
    assert_xpath: {
      'index.html': [
        // Empty link renders as Home.
        `//x:a[@id='toplevel-to-toplevel-empty' and @href='' and text()=' Home']`,
        // Non-empty link renders as its actual text.
        `//x:a[@id='toplevel-to-toplevel-nonempty' and @href='' and text()='My toplevel']`,
        // Toplevel project header renders as actual text in static.
        xpath_header(1, '', "x:a[@href='split.html' and text()='My toplevel']"),
        // Parent link of children of toplevel project header show as "Home".
        xpath_header_parent(2, 'toplevel-2', '', 'Home'),
      ],
      'split.html': [
        `//x:a[@id='toplevel-to-toplevel-empty' and @href='index.html' and text()=' Home']`,
        `//x:a[@id='toplevel-to-toplevel-nonempty' and @href='index.html' and text()='My toplevel']`,
      ],
      'toplevel-2.html': [
        `//x:a[@id='toplevel-2-to-toplevel-empty' and @href='index.html' and text()=' Home']`,
        `//x:a[@id='toplevel-2-to-toplevel-nonempty' and @href='index.html' and text()='My toplevel']`,
        xpath_header_parent(1, 'toplevel-2', 'index.html', 'Home'),
      ],
      'notindex.html': [
        `//x:a[@id='notindex-to-toplevel-empty' and @href='index.html' and text()=' Home']`,
        `//x:a[@id='notindex-to-toplevel-nonempty' and @href='index.html' and text()='My toplevel']`,
        xpath_header_parent(1, 'notindex', 'index.html', 'Home'),
        // Ancestors metadata show Home as Home.
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html' and text()=' Home']`,
        // Incoming links show Home as Home.
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html' and text()=' Home']`,
      ]
    },
  },
)
assert_lib('x: to empty home header',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      // We are requiring a space after the = for now. Not ideal
      // but not in the mood for changing the tokenizer either...
      'index.bigb': `=${' '}

<>{id=toplevel-to-toplevel-empty}
`,
    },
    assert_xpath: {
      'index.html': [
        `//x:a[@id='toplevel-to-toplevel-empty' and @href='' and text()=' Home']`,
      ],
    },
  },
)
assert_lib('x: internal link to non-included non-toplevel header in another file',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[another-file]
`,
      'notindex.bigb': `= Notindex

\\x[another-file-2]
`,
      'another-file.bigb': `= Another file

== Another file 2
`,
    },
    assert_xpath: {
      'notindex.html': [
        "//x:a[@href='another-file.html#another-file-2' and text()='another file 2']",
      ]
    },
  },
)
assert_lib('x: internal link to included header in another file',
  // I kid you not. Everything breaks everything.
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[another-file]

\\x[another-file-h2]

\\Include[another-file]
`,
      'another-file.bigb': `= Another file

== Another file h2
`
    },
    assert_xpath: {
      'index.html': [
        "//x:a[@href='another-file.html' and text()='another file']",
        "//x:a[@href='another-file.html#another-file-h2' and text()='another file h2']",
      ]
    }
  },
)
assert_lib_ast('x: internal link to ids in the current file with split',
  // TODO this test is ridiculously overbloated and is likely covered in other tests already.
  `= Notindex

\\x[notindex]

\\x[bb]

\\Q[\\x[bb]{full}]

\\x[image-bb][image bb 1]

== bb

\\x[notindex][bb to notindex]

\\x[bb][bb to bb]

\\x[image-bb][bb to image bb]

\\Image[bb.png]{title=bb}
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('Notindex')]}),
    a('P', [a('x', undefined, {href: [t('notindex')]})]),
    a('P', [a('x', undefined, {href: [t('bb')]})]),
    a('Q', [a('x', undefined, {href: [t('bb')]})]),
    a('P', [a('x', [t('image bb 1')], {href: [t('image-bb')]})]),
    a('H', undefined, {level: [t('2')], title: [t('bb')]}),
    a('P', [a('x', [t('bb to notindex')], {href: [t('notindex')]})]),
    a('P', [a('x', [t('bb to bb')], {href: [t('bb')]})]),
    a('P', [a('x', [t('bb to image bb')], {href: [t('image-bb')]})]),
    a(
      'Image',
      undefined,
      {
        src: [t('bb.png')],
        title: [t('bb')],
      },
    ),
  ],
  {
    assert_xpath: {
      'notindex.html': [
        // Empty URL points to start of the document, which is exactly what we want.
        // https://stackoverflow.com/questions/5637969/is-an-empty-href-valid
        "//x:div[@class='p']//x:a[@href='' and text()='notindex']",
        "//x:div[@class='p']//x:a[@href='#bb' and text()='bb']",
        "//x:blockquote//x:a[@href='#bb' and text()='Section \"bb\"']",
        // https://github.com/ourbigbook/ourbigbook/issues/94
        "//x:a[@href='#bb' and text()='bb to bb']",
        "//x:a[@href='#image-bb' and text()='image bb 1']",

        // Links to the split versions.
        xpath_header_split(1, 'notindex', 'notindex-split.html', ourbigbook.SPLIT_MARKER_TEXT),
        xpath_header_split(2, 'bb', 'bb.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'notindex-split.html': [
        "//x:div[@class='p']//x:a[@href='notindex.html#bb' and text()='bb']",
        // https://github.com/ourbigbook/ourbigbook/issues/130
        "//x:blockquote//x:a[@href='notindex.html#bb' and text()='Section \"bb\"']",
        // Link to the split version.
        xpath_header_split(1, 'notindex', 'notindex.html', ourbigbook.NOSPLIT_MARKER_TEXT),
        // Internal link inside split header.
        "//x:a[@href='notindex.html#image-bb' and text()='image bb 1']",
      ],
      'bb.html': [
        // Cross-page split-header parent link.
        xpath_header_parent(1, 'bb', 'notindex.html', 'Notindex'),
        "//x:a[@href='notindex.html' and text()='bb to notindex']",
        "//x:a[@href='notindex.html#bb' and text()='bb to bb']",
        // Link to the split version.
        xpath_header_split(1, 'bb', 'notindex.html#bb', ourbigbook.NOSPLIT_MARKER_TEXT),
        // Internal link inside split header.
        "//x:a[@href='#image-bb' and text()='bb to image bb']",
      ],
    },
    convert_opts: { split_headers: true },
    convert_before_norender: ['notindex.bigb', 'index.bigb'],
    filesystem: Object.assign({}, default_filesystem, {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'bb.png': ''
    }),
    input_path_noext: 'notindex',
  },
)
assert_lib_ast('x: full link to numbered header shows the number',
  `= Notindex

\\Q[\\x[bb]{full}]

== bb
`,
  undefined,
  {
    assert_xpath: {
      'notindex.html': [
        "//x:blockquote//x:a[@href='#bb' and text()='Section 1. \"bb\"']",
      ],
      'notindex-split.html': [
        "//x:blockquote//x:a[@href='notindex.html#bb' and text()='Section 1. \"bb\"']",
      ],
    },
    convert_opts: { split_headers: true },
    convert_before_norender: ['notindex.bigb', 'index.bigb'],
    filesystem: Object.assign({}, default_filesystem, {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'bb.png': '',
      'ourbigbook.json': '{ "h": { "numbered": true } }',
    }),
    input_path_noext: 'notindex',
  },
)
assert_lib('x: splitDefault true and splitDefaultNotToplevel true',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
      ourbigbook_json: {
        h: {
          splitDefault: true,
          splitDefaultNotToplevel: true,
        }
      },
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\x[toplevel][toplevel to toplevel]

\\x[toplevel-h2][toplevel to toplevel h2]

\\Include[notindex]

== Toplevel h2

\\x[toplevel][toplevel h2 to toplevel]

\\x[toplevel-h2][toplevel h2 to toplevel h2]

=== Toplevel h3

\\x[toplevel][toplevel h3 to toplevel]

== Toplevel h2 2

\\x[toplevel-h2][toplevel h2 2 to toplevel h2]
`,
      'notindex.bigb': `= Notindex

\\x[toplevel][notindex to toplevel]

\\x[toplevel-h2][notindex to toplevel h2]

== Notindex h2

\\x[toplevel][notindex h2 to toplevel]

\\x[toplevel-h2][notindex h2 to toplevel h2]

=== Notindex h3

\\x[toplevel][notindex h3 to toplevel]
`,
    },
    assert_xpath: {
      'notindex.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex to toplevel']",
        "//x:div[@class='p']//x:a[@href='toplevel-h2.html' and text()='notindex to toplevel h2']",

        // This output is not split.
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='toplevel-h2.html' and text()='notindex h2 to toplevel h2']",
      ],
      'index.html': [
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel to toplevel']",
        "//x:div[@class='p']//x:a[@href='#toplevel-h2' and text()='toplevel to toplevel h2']",

        // This output is not split.
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='#toplevel-h2' and text()='toplevel h2 to toplevel h2']",

        // Links to the split versions.
        xpath_header_split(2, 'toplevel-h2', 'toplevel-h2.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'toplevel-h2.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='toplevel h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel h2 to toplevel h2']",
        xpath_header_split(1, 'toplevel-h2', 'index.html#toplevel-h2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      'notindex-h2.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='toplevel-h2.html' and text()='notindex h2 to toplevel h2']",
        xpath_header_split(1, 'notindex-h2', 'notindex.html#notindex-h2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
    },
    assert_not_xpath: {
      'index.html': [
        // There is no split version of this header.
        xpath_header_split(1, '', undefined, ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'toplevel-h2.html': [
        // This output is split.
        "//x:div[@class='p']//x:a[text()='index h3 to toplevel']",
      ],
      'notindex-h2.html': [
        // This output is split.
        "//x:div[@class='p']//x:a[text()='notindex h3 to toplevel']",
      ],
    },
    assert_not_exists: [
      'split.html',
      'nosplit.html',
      'notindex-split.html',
      'notindex-nosplit.html',
    ],
  },
)
assert_lib('x: splitDefault false and splitDefaultNotToplevel true',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
      ourbigbook_json: {
        h: {
          splitDefault: false,
          splitDefaultNotToplevel: true,
        }
      },
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\x[toplevel][toplevel to toplevel]

\\x[toplevel-h2][toplevel to toplevel h2]

\\Include[notindex]
\\Include[no-children]

== Toplevel h2

\\x[toplevel][toplevel h2 to toplevel]

\\x[toplevel-h2][toplevel h2 to toplevel h2]

=== Toplevel h3

\\x[toplevel][toplevel h3 to toplevel]

== Toplevel h2 2

\\x[toplevel-h2][toplevel h2 2 to toplevel h2]
`,
      'notindex.bigb': `= Notindex

\\x[toplevel][notindex to toplevel]

\\x[toplevel-h2][notindex to toplevel h2]

== Notindex h2

\\x[toplevel][notindex h2 to toplevel]

\\x[toplevel-h2][notindex h2 to toplevel h2]

=== Notindex h3

\\x[toplevel][notindex h3 to toplevel]
`,
      'no-children.bigb': `= No children
`,
    },
    assert_xpath: {
      'notindex.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex to toplevel']",
        "//x:div[@class='p']//x:a[@href='index.html#toplevel-h2' and text()='notindex to toplevel h2']",

        // This output is not split.
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='index.html#toplevel-h2' and text()='notindex h2 to toplevel h2']",
      ],
      'index.html': [
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel to toplevel']",
        "//x:div[@class='p']//x:a[@href='#toplevel-h2' and text()='toplevel to toplevel h2']",

        // This output is not split.
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='#toplevel-h2' and text()='toplevel h2 to toplevel h2']",

        // Links to the split versions.
        xpath_header_split(2, 'toplevel-h2', 'toplevel-h2.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'toplevel-h2.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='toplevel h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='index.html#toplevel-h2' and text()='toplevel h2 to toplevel h2']",
        // https://github.com/ourbigbook/ourbigbook/issues/271
        xpath_header_split(1, 'toplevel-h2', 'index.html#toplevel-h2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      'notindex-h2.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='index.html#toplevel-h2' and text()='notindex h2 to toplevel h2']",
        // https://github.com/ourbigbook/ourbigbook/issues/271
        xpath_header_split(1, 'notindex-h2', 'notindex.html#notindex-h2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
    },
    assert_not_xpath: {
      'index.html': [
        // There is no split version of this header.
        xpath_header_split(1, '', undefined, ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'no-children.html': [
        // There is no split version of this header.
        xpath_header_split(1, 'no-children', undefined, ourbigbook.SPLIT_MARKER_TEXT),
        xpath_header_split(1, 'no-children', undefined, ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      'toplevel-h2.html': [
        // This output is split.
        "//x:div[@class='p']//x:a[text()='index h3 to toplevel']",
      ],
      'notindex-h2.html': [
        // This output is split.
        "//x:div[@class='p']//x:a[text()='notindex h3 to toplevel']",
      ],
    },
    assert_not_exists: [
      'split.html',
      'nosplit.html',
      'notindex-split.html',
      'notindex-nosplit.html',
    ],
  },
)
assert_lib(
  'x: header splitDefault argument',
  // https://github.com/ourbigbook/ourbigbook/issues/131
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel
{splitDefault}

\\x[][toplevel to toplevel empty]

\\x[toplevel][toplevel to toplevel synonym]

\\x[image-my-image-toplevel][toplevel to my image toplevel]

\\x[h2][toplevel to h2]

\\x[image-my-image-h2][toplevel to my image h2]

\\x[notindex][toplevel to notindex]

\\x[notindex-h2][toplevel to notindex h2]

\\Image[img.jpg]{title=My image toplevel}

\\Include[notindex]

== H2

\\x[][h2 to toplevel empty]

\\x[toplevel][h2 to toplevel synonym]

\\x[image-my-image-toplevel][h2 to my image toplevel]

\\x[h2][h2 to h2]

\\x[image-my-image-h2][h2 to my image h2]

\\x[notindex][h2 to notindex]

\\x[notindex-h2][h2 to notindex h2]

\\Image[img.jpg]{title=My image h2}

== Split suffix
{splitSuffix}
`,
      'notindex.bigb': `= Notindex

\\x[toplevel][notindex to toplevel]

\\x[image-my-image-toplevel][notindex to my image toplevel]

\\x[h2][notindex to h2]

\\x[image-my-image-h2][notindex to my image h2]

\\x[notindex][notindex to notindex]

\\x[notindex-h2][notindex to notindex h2]

\\Image[img.jpg]{title=My image notindex}

== Notindex h2

\\x[toplevel][notindex h2 to toplevel]

\\x[image-my-image-toplevel][notindex h2 to my image toplevel]

\\x[h2][notindex h2 to h2]

\\x[image-my-image-h2][notindex h2 to my image h2]

\\x[notindex][notindex h2 to notindex]

\\x[notindex-h2][notindex h2 to notindex h2]

\\Image[img.jpg]{title=My image notindex h2}
`,
      'img.jpg': '',
    },
    assert_xpath: {
      // This is he split one.
      'index.html': [
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel to toplevel empty']",
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel to toplevel synonym']",
        "//x:div[@class='p']//x:a[@href='h2.html' and text()='toplevel to h2']",
        // That one is nosplit by default.
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='toplevel to notindex']",
        // A child of a nosplit also becomes nosplit by default.
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='toplevel to notindex h2']",

        // The toplevel split header does not get a numerical prefix.
        xpath_header(1, '', "x:a[@href='' and text()='Toplevel']"),

        // Images.
        "//x:div[@class='p']//x:a[@href='#image-my-image-toplevel' and text()='toplevel to my image toplevel']",
        "//x:div[@class='p']//x:a[@href='h2.html#image-my-image-h2' and text()='toplevel to my image h2']",

        // Split/nosplit.
        xpath_header_split(1, '', 'nosplit.html', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      'nosplit.html': [
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel to toplevel empty']",
        // Although h2 is split by default, it is already rendered in the current page,
        // so just link to the current page render instead.
        "//x:div[@class='p']//x:a[@href='#h2' and text()='toplevel to h2']",
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='toplevel to notindex']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='toplevel to notindex h2']",

        "//x:div[@class='p']//x:a[@href='' and text()='h2 to toplevel empty']",
        "//x:div[@class='p']//x:a[@href='' and text()='h2 to toplevel synonym']",
        "//x:div[@class='p']//x:a[@href='#h2' and text()='h2 to h2']",
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='h2 to notindex']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='h2 to notindex h2']",

        // Images.
        "//x:div[@class='p']//x:a[@href='#image-my-image-toplevel' and text()='toplevel to my image toplevel']",
        "//x:div[@class='p']//x:a[@href='#image-my-image-h2' and text()='toplevel to my image h2']",
        "//x:div[@class='p']//x:a[@href='#image-my-image-toplevel' and text()='h2 to my image toplevel']",
        "//x:div[@class='p']//x:a[@href='#image-my-image-h2' and text()='h2 to my image h2']",

        // Headers.
        xpath_header(1, '', "x:a[@href='index.html' and text()='Toplevel']"),
        xpath_header(2, 'h2', "x:a[@href='h2.html' and text()='H2']"),

        // Spilt/nosplit.
        xpath_header_split(1, '', 'index.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'h2.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='h2 to toplevel empty']",
        "//x:div[@class='p']//x:a[@href='' and text()='h2 to h2']",
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='h2 to notindex']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='h2 to notindex h2']",

        // The toplevel split header does not get a numerical prefix.
        xpath_header(1, 'h2', "x:a[@href='' and text()='H2']"),

        // Images.
        "//x:div[@class='p']//x:a[@href='index.html#image-my-image-toplevel' and text()='h2 to my image toplevel']",
        "//x:div[@class='p']//x:a[@href='#image-my-image-h2' and text()='h2 to my image h2']",

        // Spilt/nosplit.
        xpath_header_split(1, 'h2', 'nosplit.html#h2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      'split-suffix-split.html': [
      ],
      'notindex.html': [
        // Link so the split one of index because that's the default of that page.
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex to toplevel']",
        "//x:div[@class='p']//x:a[@href='h2.html' and text()='notindex to h2']",
        "//x:div[@class='p']//x:a[@href='' and text()='notindex to notindex']",
        "//x:div[@class='p']//x:a[@href='#notindex-h2' and text()='notindex to notindex h2']",

        // This is he nosplit one, so notindex h2 is also here.
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='h2.html' and text()='notindex h2 to h2']",
        "//x:div[@class='p']//x:a[@href='' and text()='notindex h2 to notindex']",
        "//x:div[@class='p']//x:a[@href='#notindex-h2' and text()='notindex h2 to notindex h2']",

        // Images.
        "//x:div[@class='p']//x:a[@href='h2.html#image-my-image-h2' and text()='notindex to my image h2']",
        "//x:div[@class='p']//x:a[@href='h2.html#image-my-image-h2' and text()='notindex h2 to my image h2']",

        // Headers.
        xpath_header(1, 'notindex', "x:a[@href='notindex-split.html' and text()='Notindex']"),
        xpath_header(2, 'notindex-h2', "x:a[@href='notindex-h2.html' and text()='Notindex h2']"),

        // Spilt/nosplit.
        xpath_header_split(1, 'notindex', 'notindex-split.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'notindex-split.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex to toplevel']",
        "//x:div[@class='p']//x:a[@href='h2.html' and text()='notindex to h2']",
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='notindex to notindex']",

        // Link from split to another header inside the same nonsplit page.
        // Although external links to this header would to to its default which is nosplit,
        // mabe when we are inside it in split mode (a rarer use case) then we should just remain
        // inside of split mode.
        //"//x:div[@class='p']//x:a[@href='notindex-h2.html' and text()='notindex to notindex h2']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='notindex to notindex h2']",

        // The toplevel split header does not get a numerical prefix.
        xpath_header(1, 'notindex', "x:a[@href='' and text()='Notindex']"),

        // Spilt/nosplit.
        xpath_header_split(1, 'notindex', 'notindex.html', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      'notindex-h2.html': [
        "//x:div[@class='p']//x:a[@href='index.html' and text()='notindex h2 to toplevel']",
        "//x:div[@class='p']//x:a[@href='h2.html' and text()='notindex h2 to h2']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='notindex h2 to notindex h2']",

        // Link from split to another header inside the same nonsplit page.
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='notindex h2 to notindex']",

        // The toplevel split header does not get a numerical prefix.
        xpath_header(1, 'notindex-h2', "x:a[@href='' and text()='Notindex h2']"),

        // Spilt/nosplit.
        xpath_header_split(1, 'notindex-h2', 'notindex.html#notindex-h2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
    }
  }
)
assert_lib('x: internal link to non-included image in another file',
  // https://github.com/ourbigbook/ourbigbook/issues/199
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'notindex.bigb': `= Notindex

\\x[image-bb]
`,
      'notindex2.bigb': `= Notindex2

== Notindex2 2

\\Image[aa]{external}
{title=bb}
`
    },
    assert_xpath: {
      'notindex.html': [
        "//x:div[@class='p']//x:a[@href='notindex2.html#image-bb' and text()='Figure \"bb\"']",
      ],
    }
  },
)
assert_lib_ast('x: internal link with link inside it does not blow up',
  `= asdf
{id=http://example.com}

\\x[http://example.com]
`,
  [
    a('H', undefined,
      {
        level: [t('1')],
        title: [t('asdf')],
      },
      {
        id: 'http:\/\/example.com',
      }
    ),
    a('P', [
      a('x', undefined, {
        href: [
          a('a', undefined, {'href': [t('http:\/\/example.com')]}),
        ],
      }),
    ]),
  ],
)
assert_lib('x: to image in another file that has x title in another file',
  // https://github.com/ourbigbook/ourbigbook/issues/198
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[tmp]
\\Include[tmp2]
`,
      'tmp.bigb': `= Tmp

\\x[image-tmp2-2]
`,
     'tmp2.bigb': `= Tmp2

\\Image[a]{external}
{title=\\x[tmp2-2]}

== Tmp2 2
`,
    },
  }
)
// TODO
//it('outputPathBase', () => {
//  function assert(args, dirname, basename) {
//    args.path_sep = '/'
//    if (args.ast_undefined === undefined ) { args.ast_undefined = false }
//    const ret = ourbigbook.outputPathBase(args)
//    assert.strictEqual(ret.dirname, dirname)
//    assert.strictEqual(ret.basename, basename)
//  }
//
//  assert({
//    ast_undefined: false,
//    ast_id,
//    ast_input_path,
//    ast_is_first_header_in_input_file,
//    ast_split_default,
//    ast_toplevel_id,
//    context_to_split_headers,
//    cur_toplevel_id,
//    splitDefaultNotToplevel,
//    split_suffix,
//  }, )
//
//  //assert(
//  //  {
//  //    'notindex.bigb',
//  //    'notindex',
//  //  },
//  //);
//  //assert.deepStrictEqual(
//  //  ourbigbook.output_path_parts(
//  //    'index.bigb',
//  //    'index',
//  //    context,
//  //  ),
//  //  ['', 'index']
//  //);
//  //assert.deepStrictEqual(
//  //  ourbigbook.output_path_parts(
//  //    'index.bigb',
//  //    'index',
//  //    context,
//  //  ),
//  //  ['', 'index']
//  //);
//});
// Internal links \x
// https://github.com/ourbigbook/ourbigbook/issues/213
assert_lib_ast('x: internal link magic simple sane',
  `= Notindex

== My header

\\x[My headers]{magic}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#my-header' and text()='My headers']",
    ],
  }
)
assert_lib_ast('x: internal link magic simple shorthand',
  `= Notindex

== My header

<My headers>
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#my-header' and text()='My headers']",
    ],
  }
)
assert_lib_ast('x: internal link magic in title',
  `= Notindex

== My header

\\Image[a.png]{external}
{title=<My headers> are amazing}

\\x[image-my-headers-are-amazing]
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#image-my-headers-are-amazing' and text()='Figure 1. \"My headers are amazing\"']",
    ],
  }
)
assert_lib_ast('x: internal link magic shorthand escape',
  `a\\<>b`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p' and text()='a<>b']",
    ],
  }
)
assert_lib_ast('x: internal link magic with full uses full content',
  `= Notindex

== My header

\\x[My headers]{magic}{full}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#my-header' and text()='Section \"My header\"']",
    ],
  }
)
assert_lib('x: internal link magic cross file plural resolution',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'notindex.bigb': `= Notindex

<dogs>

<two dogs>

<my scope/in scope>
`,
      'notindex2.bigb': `= Notindex2

== Dog

== Two dogs

== My Scope
{scope}

=== In scope
`,
    },
    assert_xpath: {
      'notindex.html': [
        "//x:div[@class='p']//x:a[@href='notindex2.html#dog' and text()='dogs']",
        "//x:div[@class='p']//x:a[@href='notindex2.html#two-dogs' and text()='two dogs']",
        "//x:div[@class='p']//x:a[@href='notindex2.html#my-scope/in-scope' and text()='in scope']",
      ],
    },
  },
)
assert_lib('x: tuberculosis hysteresis bug',
  // https://github.com/plurals/pluralize/issues/172
  {
    filesystem: {
      'index.bigb': `= Toplevel

<Hysteresis>{id=x1}

<Hysteresis>{c}{id=x2}

== Hysteresis
`,
    },
    convert_dir: true,
    assert_xpath: {
      'index.html': [
        "//x:a[@id='x1' and text()='Hysteresis']",
        "//x:a[@id='x2' and text()='Hysteresis']",
      ]
    },
  }
)
assert_lib('x: pluralize uses plural given for user in case of differences',
  // https://github.com/plurals/pluralize/pull/209
  // pluralize does germans -> german -> germen
  // If user does a sane link \x[german]{p} then it blows up as germen
  // and there's nothing we can do besides patching
  // However, if user does insane link <Germans>, then we can just keep it
  // as the user gave.
  {
    filesystem: {
      'index.bigb': `= Toplevel

<Germans>{id=short-german}

\\x[german]{c}{p}{id=long-german}

<The Germans>{id=short-the-german}

<The germans>{id=short-tolower-the-german}

== German

== The German
`,
    },
    convert_dir: true,
    assert_xpath: {
      'index.html': [
        "//x:a[@id='short-german' and text()='Germans']",
        "//x:a[@id='short-the-german' and text()='The Germans']",
        "//x:a[@id='short-tolower-the-german' and text()='The Germans']",
        // Fails unless we patch, no way around it.
        "//x:a[@id='long-german' and text()='Germen']",
      ]
    },
  }
)
it('x: accented plural magic links preserve whole words in HTML and bigb round trips', async () => {
  for (const [title, text] of [
    ['Ångström', 'angstroms'],
    ['Ångström', 'Angstroms'],
    ['Ångström', 'ångströms'],
    ['Cafe\u0301', 'cafes'],
    ['Cafe\u0301', 'cafe\u0301s'],
  ]) {
    const source = `= Home\n\n== ${title}\n\n== Other\n\nDistances in <${text}>.\n`
    const checkHtml = async input => {
      const extra = {}
      const html = await ourbigbook.convert(input, {}, extra)
      assert.deepStrictEqual(extra.errors, [])
      assert_xpath(`//x:div[@class="p"]/x:a[@href="#${ourbigbook.titleToId(title)}" and text()="${text}"]`, html)
    }
    await checkHtml(source)
    const extra = {}
    const output = await ourbigbook.convert(source, { output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK }, extra)
    assert.deepStrictEqual(extra.errors, [])
    assert(output.includes(`Distances in <${text}>.`), output)
    await checkHtml(output)
  }
})

it('x: possessive magic links preserve the last word in HTML and bigb round trips', async () => {
  for (const [title, capitalized] of [['Nicolaas Bloembergen', true], ['Laser', false], ["O'Neill", true]]) {
    const text = `${capitalized ? title : title.toLowerCase()}'s`
    const source = `= Home\n\n== ${title}\n${capitalized ? '{c}\n' : ''}\n== Other\n\n<${text}> theoretical work.\n`
    const checkHtml = async input => {
      const extra = {}
      const html = await ourbigbook.convert(input, {}, extra)
      assert.deepStrictEqual(extra.errors, [])
      assert_xpath(`//x:div[@class="p"]/x:a[@href="#${ourbigbook.titleToId(title)}" and text()="${text}"]`, html)
    }
    await checkHtml(source)
    const extra = {}
    const output = await ourbigbook.convert(source, { output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK }, extra)
    assert.deepStrictEqual(extra.errors, [])
    assert(output.includes(`<${text}> theoretical work.`), output)
    await checkHtml(output)
  }
})

assert_lib('x: internal link magic detects capitalization and plural on output',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
     'notindex.bigb': `= Notindex

<Dog>

<two dogs>

<cat>

<one cats>
`,
     'notindex2.bigb': `= Notindex2

== DoG

== Two Dogs

== Cat
{c}

== one Cat
`,
    },
    assert_xpath: {
      'notindex.html': [
        "//x:div[@class='p']//x:a[@href='notindex2.html#dog' and text()='DoG']",
        "//x:div[@class='p']//x:a[@href='notindex2.html#two-dogs' and text()='two Dogs']",
        "//x:div[@class='p']//x:a[@href='notindex2.html#cat' and text()='Cat']",
        "//x:div[@class='p']//x:a[@href='notindex2.html#one-cat' and text()='one Cats']",
      ],
    },
  },
)
assert_lib_ast('x: internal link magic shorthand to scope',
  `= Notindex

\\Q[<My scope/In scope>]{id=same}

\\Q[<My scope/in scope>]{id=lower}

== My scope
{scope}

=== In scope
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@id='same']//x:blockquote//x:a[@href='#my-scope/in-scope' and text()='In scope']",
      // Case is controlled only by the last scope component.
      "//x:div[@id='lower']//x:blockquote//x:a[@href='#my-scope/in-scope' and text()='in scope']",
    ],
  }
)
assert_lib_ast('x: internal link magic shorthand to header file argument',
  `= Notindex

<path/to/my_file.jpg>{file}

== path/to/my_file.jpg
{file}
`,
  undefined,
  {
    assert_xpath_stdout: [
      `//x:div[@class='p']//x:a[@href='#${ourbigbook.FILE_PREFIX}/path/to/my_file.jpg' and text()='path/to/my_file.jpg']`,
    ],
    filesystem: {
      'path/to/my_file.jpg': '',
    },
  }
)
assert_lib_ast('x: topic link: basic shorthand',
  `a #Dogs b\n`,
  [
    a('P', [
      t('a '),
      a('x', undefined, {
        href: [t('Dogs')],
        topic: [],
      }),
      t(' b'),
    ]),
  ],
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/-/topic/dog' and text()='Dogs']",
    ]
  },
)
assert_lib_ast('x: topic link: at start of document does not blow up',
  `#Dog\n`,
  [
    a('P', [
      a('x', undefined, {
        href: [t('Dog')],
        topic: [],
      }),
    ]),
  ],
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/-/topic/dog' and text()='Dog']",
    ]
  },
)
assert_lib_ast('x: topic link: shorthand escape',
  'a \\#Dogs b\n',
  [
    a('P', [
      t('a #Dogs b'),
    ]),
  ],
)
assert_lib('x: topic link: sane',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= tmp

\\x[Sane Link]{topic}

\\x[Sane Link With Content][My Content]{topic}

\\x[Many Dogs]{topic}

\\x[Many Cats]{topic}{p=1}

<#Shorthand Link>
`
    },
    assert_xpath: {
      'index.html': [
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/-/topic/sane-link' and text()='Sane Link']",
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/-/topic/sane-link-with-content' and text()='My Content']",
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/-/topic/shorthand-link' and text()='Shorthand Link']",
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/-/topic/many-dog' and text()='Many Dogs']",
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/-/topic/many-cats' and text()='Many Cats']",
      ],
    },
  },
)
assert_lib_ast('x: internal link c simple',
  `= Tmp

== Dog

\\x[dog]{c}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#dog' and text()='Dog']",
    ],
  }
)
assert_lib_ast('x: internal link p simple',
  `= Tmp

== Dog

\\x[dog]{p}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#dog' and text()='dogs']",
    ],
  }
)
assert_lib_ast('x: internal link c handles non plaintext first argument',
  // Go deep into the first argument tree to find the first text element.
  `= Tmp

== \\i[Good] dog

\\x[good-dog]
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#good-dog']//x:i[text()='good']",
    ],
  }
)
assert_lib_ast('x: internal link c handles nested macros',
  // Test that we recursively find plaintext inside nested macros.
  `= Tmp

== \\b[\\i[Case]] inner

\\x[case-inner]
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#case-inner']//x:b//x:i[text()='case']",
    ],
  }
)
assert_lib_ast('x: internal link p ignores non plaintext last argument',
  // Maybe we should go deep into the last argument tree. But let's KISS for now.
  `= Tmp

== Good \\i[dog]

\\x[good-dog]{p}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[@class='p']//x:a[@href='#good-dog']//x:i[text()='dog']",
    ],
  }
)
assert_lib('x: x_external_prefix option',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
     'notindex.bigb': `= Notindex

\\x[notindex][notindex to notindex]

\\x[notindex-2][notindex to notindex 2]

\\x[notindex2][notindex to notindex2]

\\x[notindex2-2][notindex to notindex2 2]

== Notindex 2
`,
     'notindex2.bigb': `= Notindex2

== Notindex2 2
`,
    },
    convert_opts: {
      x_external_prefix: 'asdf/'
    },
    assert_xpath: {
      'notindex.html': [
        // Internal links: unchanged.
        "//x:div[@class='p']//x:a[@href='' and text()='notindex to notindex']",
        "//x:div[@class='p']//x:a[@href='#notindex-2' and text()='notindex to notindex 2']",
        // External links: add the prefix.
        "//x:div[@class='p']//x:a[@href='asdf/notindex2.html' and text()='notindex to notindex2']",
        "//x:div[@class='p']//x:a[@href='asdf/notindex2.html#notindex2-2' and text()='notindex to notindex2 2']",
      ],
    },
  }
)
assert_lib('x: ourbigbook.json xPrefix',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
      ourbigbook_json: {
        xPrefix: 'asdf/',
      },
    },
    filesystem: {
      'index.bigb': `= Toplevel

<Toplevel>[toplevel to toplevel]

<Toplevel 2>[toplevel to toplevel 2]

<Notindex>[toplevel to notindex]

<Notindex 2>[toplevel to notindex 2]

\\Include[notindex]
\\Include[subdir/notindex]
\\Include[subdir/notindex2]
\\Include[subdir/subdir2/notindex]

== Toplevel 2
`,
      'notindex.bigb': `= Notindex

== Notindex 2
`,
      'subdir/notindex.bigb': `= Notindex

<Notindex 2>[notindex to notindex 2]

<Notindex2 2>[notindex to notindex2 2]

== Notindex 2
`,
      'subdir/notindex2.bigb': `= Notindex2

== Notindex2 2
`,
      'subdir/subdir2/notindex.bigb': `= Notindex

</Notindex 2>[subdir/subdir2/notindex to notindex 2]
`,
    },
    assert_xpath: {
      'index.html': [
        // Maybe we'd want:
        //`//x:h1//x:a[@href='asdf']`,
        // but would be slightly inconsistent with the following, so not sure...
        "//x:div[@class='p']//x:a[@href='' and text()='toplevel to toplevel']",
        "//x:div[@class='p']//x:a[@href='#toplevel-2' and text()='toplevel to toplevel 2']",
        "//x:div[@class='p']//x:a[@href='asdf/notindex.html' and text()='toplevel to notindex']",
        "//x:div[@class='p']//x:a[@href='asdf/notindex.html#notindex-2' and text()='toplevel to notindex 2']",
      ],
      'split.html': [
        "//x:div[@class='p']//x:a[@href='asdf/index.html#toplevel-2' and text()='toplevel to toplevel 2']",
        "//x:div[@class='p']//x:a[@href='asdf/notindex.html#notindex-2' and text()='toplevel to notindex 2']",
      ],
      'notindex.html': [
        // Don't add the suffix for -split or -nosplit outputs. Rationale: they don't
        // exist on Web, which is the main use case that we redirect to. Just keep them working locally instead.
        xpath_header_split(1, 'notindex', 'notindex-split.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'subdir/notindex.html': [
        "//x:div[@class='p']//x:a[@href='#notindex-2' and text()='notindex to notindex 2']",
        "//x:div[@class='p']//x:a[@href='asdf/subdir/notindex2.html#notindex2-2' and text()='notindex to notindex2 2']",
      ],
      'subdir/subdir2/notindex.html': [
        "//x:div[@class='p']//x:a[@href='asdf/subdir/subdir2/../../notindex.html#notindex-2' and text()='subdir/subdir2/notindex to notindex 2']",
      ],
    },
  },
)
assert_lib(
  'x: directory name is removed from link to subdir h2',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[subdir/subdir-index-h2][link to subdir index h2]

\\Include[subdir]
`,
      'ourbigbook.json': `{}\n`,
      'subdir/index.bigb': `= Subdir index

== Subdir index h2
`,
    },
    assert_xpath: {
      'index.html': [
        xpath_header(1, ''),
        "//x:a[@href='subdir.html#subdir-index-h2' and text()='link to subdir index h2']",
      ]
    },
  }
)

// Infinite recursion.
// failing https://github.com/ourbigbook/ourbigbook/issues/34
assert_lib('x: internal link from image title to previous non-header without content is not allowed',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[ab]{title=cd}{external}

\\Image[ef]{title=gh \\x[image-cd]}{external}
`,
    },
    convert_dir: true,
    assert_check_db_errors: 1,
  }
)
//// TODO https://docs.ourbigbook.com/todo/image-title-with-x-to-image-with-content-incorrectly-disallowed
//assert_lib(
//  'x: internal link from image title to previous non-header with content is allowed',
//  {
//    convert_dir: true,
//    filesystem: {
//      'index.bigb': `= Toplevel
//
//\\Image[ab]{title=cd}{external}
//
//\\Image[ef]{title=gh \\x[image-cd][asdf]}{external}
//`,
//    },
//    assert_xpath: {
//      'index.html': [
//        `//x:figure[@id='image-gh-asdf']`,
//      ],
//    },
//  }
//);
//assert_lib(
//  'x: internal link from image title to previous non-header with id is allowed',
//  {
//    convert_dir: true,
//    filesystem: {
//      'index.bigb': `= Toplevel
//
//\\Image[ab]{title=cd}{external}
//
//\\Image[ef]{title=gh \\x[image-cd]}{id=image-gh-asdf}{external}
//`,
//    },
//    assert_xpath: {
//      'index.html': [
//        `//x:figure[@id='image-gh-asdf']`,
//      ],
//    },
//  }
//);
assert_lib('x: internal link from image title to following non-header is not allowed',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[ef]{title=gh \\x[image-cd]}{external}

\\Image[ab]{title=cd}{external}
`,
    },
    convert_dir: true,
    assert_check_db_errors: 1,
  }
)
assert_lib('x: circular x in title does not lead to infinite recursion',
  `= \\x[h2]
{id=h1}

== \\x[h1]
{id=h2}
`,
  {
    assert_xpath_stdout: [
      xpath_header(1, '', "x:a[@id='h1' and text()='h2']"),
      xpath_header(1, '', "x:a[@id='h2' and text()='h1']"),
    ],
  }
)
assert_lib('x: internal link self ID does not lead to infinite recursion',
  `= \\x[tmp]
`,
  {
    assert_xpath_stdout: [
      xpath_header(1, '', "x:a[@id='tmp' and text()='tmp']"),
    ],
    // TODO https://github.com/ourbigbook/ourbigbook/issues/342
    convert_opts: { ourbigbook_json: { lint: { filesAreIncluded: false } } },
  }
)
assert_lib_ast('x: internal link from image to previous header with x content without image ID works',
  `= ab

\\Image[cd]{title=\\x[ab][cd]}
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('ab')],
    }),
    a(
      'Image',
      undefined,
      {
        src: [t('cd')],
        title: [a('x', [t('cd')], {'href': [t('ab')]})],
      },
    ),
  ],
  { filesystem: { cd: '' } },
)
assert_lib_ast('x: internal link from image to previous header without x content with image ID works',
  `= ab

\\Image[cd]{title=\\x[ab]}{id=cd}
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('ab')],
    }),
    a('Image', undefined, {
      id: [t('cd')],
      src: [t('cd')],
      title: [a('x', undefined, {'href': [t('ab')]})],
    }),
  ],
  { filesystem: { cd: '' } },
)
assert_lib_ast('x: internal link from image to previous header without x content without image ID works',
  `= ab

\\Image[cd]{title=\\x[ab] cd}
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('ab')],
    }),
    a(
      'Image',
      undefined,
      {
        src: [t('cd')],
        title: [
          a('x', undefined, {'href': [t('ab')]}),
          t(' cd')
        ],
      },
      {
        id: 'image-ab-cd',
      }
    ),
  ],
  { filesystem: { cd: '' } },
)
assert_lib_ast('x: internal link from image to following header without x content without image id works',
  `= ab

\\Image[cd]{title=ef \\x[gh]}

== gh
`,
  [
    a('H', undefined, {
      level: [t('1')],
      title: [t('ab')],
    }),
    a(
      'Image',
      undefined,
      {
        src: [t('cd')],
        title: [
          t('ef '),
          a('x', undefined, {'href': [t('gh')]})
        ],
      },
      {
        id: 'image-ef-gh'
      }
    ),
    a('H', undefined, {
      level: [t('2')],
      title: [t('gh')],
    }),
  ],
  { filesystem: { cd: '' } },
)
assert_lib_error('x: internal link with parent to undefined ID does not throw',
  `= aa

\\x[bb]{parent}
`,
  3, 3, undefined,
  { convert_opts: { ourbigbook_json: { enableArg: { 'x': { 'parent': true } } } } },
)

// Scope.
assert_lib_stdin("scope: internal links work with header scope and don't throw",
`= h1

\\x[h2-1/h3-1].

== h2 1
{scope}

\\x[h3-1]

=== h3 1

\\x[h3-2]

\\x[/h2-2]

\\x[h2-2]

==== h4 1
{scope}

===== h5 1
{scope}

=== h3 2

=== h2 2

== h2 2
`
)
assert_lib_ast('scope: with parent leading slash conflict resolution',
  `= h1

= h2
{parent=h1}

= h3
{scope}
{parent=h2}

= h2
{parent=h3}

= h4
{parent=h2}

= h4
{parent=/h2}
`, [
  a('H', undefined, {level: [t('1')], title: [t('h1')]}, {id: 'h1'}),
  a('H', undefined, {level: [t('2')], title: [t('h2')]}, {id: 'h2'}),
  a('H', undefined, {level: [t('3')], title: [t('h3')]}, {id: 'h3'}),
  a('H', undefined, {level: [t('4')], title: [t('h2')]}, {id: 'h3/h2'}),
  a('H', undefined, {level: [t('5')], title: [t('h4')]}, {id: 'h3/h4'}),
  a('H', undefined, {level: [t('3')], title: [t('h4')]}, {id: 'h4'}),
]
)
assert_lib_ast('scope: with parent breakout with no leading slash',
  `= h1

= h2
{parent=h1}

= h3
{scope}
{parent=h2}

= h4
{parent=h3}

= h5
{parent=h2}
`, [
  a('H', undefined, {level: [t('1')], title: [t('h1')]}, {id: 'h1'}),
  a('H', undefined, {level: [t('2')], title: [t('h2')]}, {id: 'h2'}),
  a('H', undefined, {level: [t('3')], title: [t('h3')]}, {id: 'h3'}),
  a('H', undefined, {level: [t('4')], title: [t('h4')]}, {id: 'h3/h4'}),
  a('H', undefined, {level: [t('3')], title: [t('h5')]}, {id: 'h5'}),
]
)
assert_lib_ast('scope: parent resolves in the current branch after leaving a deeper branch',
  `= Top

= 18H
{scope}
{parent=}

= b
{parent=18H}
{scope}

= i
{parent=b}
{scope}

= Solution
{parent=i}

= 19H
{scope}
{parent=}

= i
{parent=19H}
{scope}

= Solution
{parent=i}
`, [
  a('H', undefined, {level: [t('1')], title: [t('Top')]}, {id: ''}),
  a('H', undefined, {level: [t('2')], title: [t('18H')]}, {id: '18h'}),
  a('H', undefined, {level: [t('3')], title: [t('b')]}, {id: '18h/b'}),
  a('H', undefined, {level: [t('4')], title: [t('i')]}, {id: '18h/b/i'}),
  a('H', undefined, {level: [t('5')], title: [t('Solution')]}, {id: '18h/b/i/solution'}),
  a('H', undefined, {level: [t('2')], title: [t('19H')]}, {id: '19h'}),
  a('H', undefined, {level: [t('3')], title: [t('i')]}, {id: '19h/i'}),
  a('H', undefined, {level: [t('4')], title: [t('Solution')]}, {id: '19h/i/solution'}),
], { input_path_noext: 'index' })

// https://github.com/ourbigbook/ourbigbook/issues/120
assert_lib_ast('scope: nested with parent',
  `= h1
{scope}

= h1 1
{parent=h1}
{scope}

= h1 1 1
{parent=h1-1}

= h1 1 2
{parent=h1-1}

= h1 1 3
{parent=h1/h1-1}

= h1 2
{parent=h1}
{scope}

= h1 2 1
{parent=h1-2}
{scope}

= h1 2 1 1
{parent=h1-2/h1-2-1}
`, [
  a('H', undefined, {level: [t('1')], title: [t('h1')]}, {id: 'h1'}),
  a('H', undefined, {level: [t('2')], title: [t('h1 1')]}, {id: 'h1/h1-1'}),
  a('H', undefined, {level: [t('3')], title: [t('h1 1 1')]}, {id: 'h1/h1-1/h1-1-1'}),
  a('H', undefined, {level: [t('3')], title: [t('h1 1 2')]}, {id: 'h1/h1-1/h1-1-2'}),
  a('H', undefined, {level: [t('3')], title: [t('h1 1 3')]}, {id: 'h1/h1-1/h1-1-3'}),
  a('H', undefined, {level: [t('2')], title: [t('h1 2')]}, {id: 'h1/h1-2'}),
  a('H', undefined, {level: [t('3')], title: [t('h1 2 1')]}, {id: 'h1/h1-2/h1-2-1'}),
  a('H', undefined, {level: [t('4')], title: [t('h1 2 1 1')]}, {id: 'h1/h1-2/h1-2-1/h1-2-1-1'}),
]
)
assert_lib_ast('scope: nested internal link resolves progressively',
  `= h1
{scope}

= h1 1
{parent=h1}
{scope}

= h1 1 1
{parent=h1-1}

\\x[h1-1]
`, [
  a('H', undefined, {level: [t('1')], title: [t('h1')]}, {id: 'h1'}),
  a('H', undefined, {level: [t('2')], title: [t('h1 1')]}, {id: 'h1/h1-1'}),
  a('H', undefined, {level: [t('3')], title: [t('h1 1 1')]}, {id: 'h1/h1-1/h1-1-1'}),
  a('P', [a('x', undefined, {href: [t('h1-1')]})]),
]
)
// https://github.com/ourbigbook/ourbigbook/issues/100
assert_lib_error('scope: broken parent still generates a header ID',
  `= h1

\\x[h2]

= h2
{parent=reserved-undefined}

`, 6, 1
)
assert_lib_ast('scope: internal link to toplevel scoped split header',
  `= Notindex
{scope}

== bb

\\x[cc][bb to cc]

\\x[image-bb][bb to image bb]

\\Image[bb.png]{title=bb}

== cc

\\x[image-bb][cc to image bb]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('Notindex')]}),
    a('H', undefined, {level: [t('2')], title: [t('bb')]}),
    a('P', [a('x', [t('bb to cc')], {href: [t('cc')]})]),
    a('P', [a('x', [t('bb to image bb')], {href: [t('image-bb')]})]),
    a(
      'Image',
      undefined,
      {
        src: [t('bb.png')],
        title: [t('bb')],
      },
    ),
    a('H', undefined, {level: [t('2')], title: [t('cc')]}),
    a('P', [a('x', [t('cc to image bb')], {href: [t('image-bb')]})]),
  ],
  {
    assert_xpath: {
      'notindex.html': [
        "//x:a[@href='#image-bb' and text()='bb to image bb']",
      ],
      'notindex/bb.html': [
        "//x:a[@href='../notindex.html#cc' and text()='bb to cc']",
        "//x:a[@href='#image-bb' and text()='bb to image bb']",
      ],
      'notindex/cc.html': [
        "//x:a[@href='../notindex.html#image-bb' and text()='cc to image bb']",
      ],
    },
    input_path_noext: 'notindex',
    convert_opts: { split_headers: true },
    convert_before_norender: ['index.bigb', 'notindex.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'bb.png': ''
    },
  },
)
assert_lib_ast('scope: internal link to non-toplevel scoped split header',
  // https://github.com/ourbigbook/ourbigbook/issues/173
  `= tmp

== tmp 2
{scope}

=== tmp 3

\\x[tmp][tmp 3 to tmp]

\\x[tmp-2][tmp 3 to tmp 2]

\\x[tmp-3][tmp 3 to tmp 3]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('tmp')]}),
    a('H', undefined, {level: [t('2')], title: [t('tmp 2')]}),
    a('H', undefined, {level: [t('3')], title: [t('tmp 3')]}),
    a('P', [a('x', [t('tmp 3 to tmp')], {href: [t('tmp')]})]),
    a('P', [a('x', [t('tmp 3 to tmp 2')], {href: [t('tmp-2')]})]),
    a('P', [a('x', [t('tmp 3 to tmp 3')], {href: [t('tmp-3')]})]),
  ],
  {
    assert_xpath: {
      'tmp-2/tmp-3.html': [
        "//x:a[@href='../tmp.html' and text()='tmp 3 to tmp']",
        "//x:a[@href='../tmp.html#tmp-2' and text()='tmp 3 to tmp 2']",
        "//x:a[@href='../tmp.html#tmp-2/tmp-3' and text()='tmp 3 to tmp 3']",
      ],
    },
    convert_opts: { split_headers: true },
    input_path_noext: 'tmp',
    convert_before_norender: ['index.bigb', 'tmp.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[tmp]
`,
    }
  },
)
// https://docs.ourbigbook.com#header-scope-argument-of-toplevel-headers
assert_lib_ast('scope: internal link to non-included file with toplevel scope',
  `= Notindex

\\x[toplevel-scope]

\\x[toplevel-scope/h2]

\\x[toplevel-scope/image-h1][image h1]

\\x[toplevel-scope/image-h2][image h2]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('Notindex')]}),
    a('P', [a('x', undefined, {href: [t('toplevel-scope')]})]),
    a('P', [a('x', undefined, {href: [t('toplevel-scope/h2')]})]),
    a('P', [a('x', undefined, {href: [t('toplevel-scope/image-h1')]})]),
    a('P', [a('x', undefined, {href: [t('toplevel-scope/image-h2')]})]),
  ],
  {
    assert_xpath_stdout: [
      // Not `toplevel-scope.html#toplevel-scope`.
      "//x:div[@class='p']//x:a[@href='toplevel-scope.html' and text()='toplevel scope']",
      // Not `toplevel-scope.html#toplevel-scope/h2`.
      "//x:div[@class='p']//x:a[@href='toplevel-scope.html#h2' and text()='h2']",
    ],
    assert_xpath: {
      // TODO https://github.com/ourbigbook/ourbigbook/issues/139
      //'notindex-split.html': [
      //  "//x:a[@href='toplevel-scope.html#image-h1' and text()='image h1']",
      //  "//x:a[@href='toplevel-scope/h2.html#image-h2' and text()='image h2']",
      //],
    },
    convert_before_norender: ['index.bigb', 'notindex.bigb', 'toplevel-scope.bigb'],
    input_path_noext: 'notindex',
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[toplevel-scope]
`,
      'toplevel-scope.bigb': `= Toplevel scope
{scope}

\\Image[h1.png]{title=h1}

== h2

\\Image[h2.png]{title=h2}
`,
      'h1.png': '',
      'h2.png': '',
    }
  }
)
assert_lib_ast('scope: toplevel scope gets removed from IDs in the file',
  `= Notindex
{scope}

\\x[notindex][link to notindex]

\\x[h2][link to h2]

== h2
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('Notindex')]}),
    a('P', [a('x', undefined, {href: [t('notindex')]})]),
    a('P', [a('x', undefined, {href: [t('h2')]})]),
    a('H', undefined, {level: [t('2')], title: [t('h2')]}),
  ],
  {
    assert_xpath_stdout: [
      xpath_header(1, 'notindex'),
      "//x:div[@class='p']//x:a[@href='' and text()='link to notindex']",
      "//x:div[@class='p']//x:a[@href='#h2' and text()='link to h2']",
      xpath_header(2, 'h2'),
    ],
  }
)
assert_lib(
  'scope: scope of toplevel header shows up on h1 render and on page title',
  {
    convert_opts: {
      body_only: false,
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

== Scope 1
{scope}

=== No scope 1

==== Scope 2
{scope}

===== No scope 2
`,
    },
    assert_xpath: {
      'scope-1/scope-2/no-scope-2.html': [
        "//x:h1//x:a[@href='../../index.html#scope-1' and text()='Scope 1']",
        "//x:h1//x:a[@href='../../index.html#scope-1/scope-2' and text()='Scope 2']",
        "//x:h1//x:a[@href='' and text()='No scope 2']",
        "//x:head//x:title[text()='Scope 1 / Scope 2 / No scope 2']",
      ],
    },
  }
)
assert_lib(
  // https://github.com/ourbigbook/ourbigbook/issues/376
  'scope: scope of toplevel header shows up on h1 render and on page title with directory based scopes',
  {
    convert_opts: {
      body_only: false,
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[scope-1]
`,
      'scope-1/index.bigb': `= Scope 1

== No scope 1

\\Include[scope-2]
`,
    'scope-1/scope-2/index.bigb': `= Scope 2

== No scope 2
`,
    },
    assert_xpath: {
      'scope-1.html': [
        "//x:h1//x:a[@href='scope-1/split.html' and text()='Scope 1']",
      ],
      'scope-1/no-scope-1.html': [
        "//x:h1//x:a[@href='../scope-1.html' and text()='Scope 1']",
        "//x:h1//x:a[@href='' and text()='No scope 1']",
      ],
      'scope-1/scope-2/no-scope-2.html': [
        "//x:h1//x:a[@href='../../scope-1.html' and text()='Scope 1']",
        "//x:h1//x:a[@href='../scope-2.html' and text()='Scope 2']",
        "//x:h1//x:a[@href='' and text()='No scope 2']",
        "//x:head//x:title[text()='Scope 1 / Scope 2 / No scope 2']",
      ],
    },
  }
)
assert_lib(
  'incoming links: internal link incoming links and other children simple',
  {
    convert_opts: {
      split_headers: true,
      ourbigbook_json: { enableArg: {
        'H': { 'child': true },
        'x': { 'child': true },
      } },
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[]

\\x[h2]

\\x[notindex]

\\x[h2-2]{child}

\\x[scope/scope-1]

\\Include[notindex]

== h2
{child=h2-3}
{child=h2-4}
{child=notindex-h2-2}

\\x[]

\\x[notindex]

\\x[h2-2]{child}

\\x[scope/scope-2]{child}

== h2 2

== h2 3

== h2 4

== h2 5
{tag=h2}

== No incoming

== Scope 1

== Scope
{scope}

=== Scope 1

=== Scope 2

\\x[scope-1]

\\x[scope-3]{child}

=== Scope 3

== Dog

== Cats
`,
      'notindex.bigb': `= Notindex

\\x[]

\\x[h2]

== Notindex h2
{tag=h2-2}

=== Notindex h3

== Notindex h2 2
`,
    },
    assert_xpath: {
      'index.html': [
        // Would like to test like this, but it doesn't seem implemented in this crappy xpath implementation.
        // So we revert to instrumentation instead then.
        //`//x:h2[@id='-/incoming-links']/following:://x:a[@href='#h2']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
        // Check that incoming links are capitalized, e.g. here to "H2 2".
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']` +
          `//x:a[@href='#h2' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='1' and text()='H2']`,
        // https://github.com/ourbigbook/ourbigbook/issues/155
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='2']`,
        // Check that tagged are capitalized, e.g. here to "H2 2".
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='#h2-2' and text()='H2 2']`,
      ],
      'h2.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html']`,
        // https://github.com/ourbigbook/ourbigbook/issues/155
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='index.html#h2-2']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='index.html#h2-3']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='index.html#h2-4']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='index.html#h2-5']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='index.html#scope/scope-2']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='notindex.html#notindex-h2-2']`,
      ],
      'h2-2.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html#h2']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='notindex.html#notindex-h2']`,
      ],
      'scope/scope-1.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='../index.html']`,
        // https://github.com/ourbigbook/ourbigbook/issues/173
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='../index.html#scope/scope-2']`,
      ],
      'scope/scope-2.html': [
        // https://github.com/ourbigbook/ourbigbook/issues/173
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='../index.html#scope/scope-3']`,
      ],
      'notindex.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html#h2']`,
      ],
    },
    assert_not_xpath: {
      'no-incoming.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']`,
      ],
      'scope-1.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html#scope/scope-2']`,
      ],
    },
  }
)
assert_lib(
  'incoming links: tagged not at toplevel',
  {
    convert_opts: {
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

== h2 1

\\Include[notindex]

== h2 2
`,
      'notindex.bigb': `= Notindex

== Notindex h2
{tag=h2 1}
{tag=h2 2}

== Notindex h2 2
{tag=h2 1}
{tag=}
`,
    },
    assert_xpath: {
      'index.html': [
        `//x:a[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged-not-toplevel_h2-1_notindex-h2' and text()='Notindex h2']`,
        `//x:a[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged-not-toplevel_h2-1_notindex-h2-2']`,
        `//x:a[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged-not-toplevel_h2-2_notindex-h2']`,
      ],
    },
    assert_not_xpath: {
      'index.html': [
        `//x:a[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged-not-toplevel__notindex-h2-2']`,
      ],
    },
  }
)
assert_lib(
  'incoming links: internal link incoming links from other file min notindex to index',
  {
    convert_opts: {
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\x[]
`,
    },
    assert_xpath: {
      'index.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html']`,
      ],
    },
  }
)
//assert_lib(
//  // TODO https://docs.ourbigbook.com/incoming-links-and-tagged-metadata-does-not-show-synonyms
//  'incoming links: links to synonyms show up on the list as incoming links',
//  {
//    convert_opts: {
//      split_headers: true,
//    },
//    convert_dir: true,
//    filesystem: {
//      'index.bigb': `= Toplevel
//
//== Toplevel 2
//
//= Toplevel 2 synonym
//{synonym}
//`,
//      'notindex.bigb': `= Notindex
//
//== Notindex 2
//
//\\x[toplevel-2-synonym]
//`,
//    },
//    assert_xpath: {
//      'toplevel-2.html': [
//        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#notindex-2']`,
//      ],
//    },
//  }
//)
assert_lib(
  'incoming links: internal link incoming links from other file min toplevel to notindex',
  {
    convert_opts: {
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[notindex]

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
    },
    assert_xpath: {
      'notindex.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html']`,
      ],
    },
  }
)
assert_lib(
  // We can have confusion between singular and plural here unless proper resolution is done.
  'incoming links: internal link incoming links and other children with magic',
  {
    convert_opts: {
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== Dog

== Dogs
`,
      'notindex.bigb': `= Notindex

== To dog

<dog>

== To dogs

<dogs>
`,
    },
    assert_xpath: {
      'dog.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dog']`,
      ],
      'dogs.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dogs']`,
      ],
    },
    assert_not_xpath: {
      'dog.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dogs']`,
      ],
      'dogs.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dog']`,
      ],
    },
  }
)
assert_lib(
  'incoming links: from another source file to split header simple',
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

== Dog

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== To dog

<dog>
`,
    },
    assert_xpath: {
      'dog.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dog']`,
      ],
    },
  }
)
assert_lib(
  'incoming links: from subdir without direct link to it resolves correctly',
  // Hit a bug where the incoming link was resolving wrongly to subdir/notindex.html#subdir/to-dog
  // because the File was not being fetched from DB. Adding an explicit link from "Dog" to "To dog"
  // would then fix it as it fetched the File.
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir/notindex]

== Dog
`,
      'subdir/notindex.bigb': `= Notindex

== To dog

<dog>
`,
    },
    assert_xpath: {
      'dog.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='subdir/notindex.html#to-dog']`,
      ],
    },
  }
)
assert_lib('x leading slash to escape scopes works across files',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[/notindex]

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
    },
  }
)
// TODO This test can only work after:
// https://github.com/ourbigbook/ourbigbook/issues/188
// There is no other way to test this currently, as we can't have scopes
// across source files, and since scope is a boolean, and therefore can only
// match the header's ID itself. The functionality has in theory been implemented
// in the commit that adds this commented out test.
//assert_lib('scopes hierarchy resolution works across files',
//  {
//    convert_dir: true,
//    filesystem: {
//      'index.bigb': `= Toplevel
//
//== Toplevel scope
//{scope}
//
//\\Include[notindex]
//
//== Toplevel scope 2
//{scope}
//
//\\x[notindex-h2][toplevel scope 2 to notindex h2]`,
//     'notindex.bigb': `= Notindex
//
//== Notindex h2
//`,
//    },
//    assert_xpath: {
//      'index.html': [
//        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='index scope 2 to notindex h2']",
//      ]
//    }
//  }
//);
assert_lib('scope: hierarchy resolution works across files with directories and not magic',
  // https://github.com/ourbigbook/ourbigbook/issues/229
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir/notindex]
\\Include[subdir/notindex2]
\\Include[subdir/subdir/notindex]
`,
      'subdir/notindex.bigb': `= Notindex

\\x[notindex2][toplevel to notindex2]

\\x[notindex2-h2][toplevel to notindex2 h2]

== Notindex h2
{tag=notindex2}
{tag=notindex2-h2}
`,
     'subdir/notindex2.bigb': `= Notindex2

== Notindex2 h2
`,
     'subdir/subdir/notindex.bigb': `= Notindex

\\x[notindex-h2][subdir/subdir/notindex to subdir/notindex-h2]
`,
    },
    assert_xpath: {
      'subdir/notindex.html': [
        "//x:div[@class='p']//x:a[@href='notindex2.html#notindex2-h2' and text()='toplevel to notindex2 h2']",
        "//x:div[@id='notindex-h2']//x:span[@class='tags']//x:a[@href='notindex2.html' and text()='Notindex2']",
        "//x:div[@id='notindex-h2']//x:span[@class='tags']//x:a[@href='notindex2.html#notindex2-h2']",
      ],
      'subdir/notindex2.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='notindex.html#notindex-h2']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html']`,
      ],
      'subdir/notindex-h2.html': [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='subdir/notindex.html']`,
      ],
      'subdir/subdir/notindex.html': [
        "//x:div[@class='p']//x:a[@href='../notindex.html#notindex-h2' and text()='subdir/subdir/notindex to subdir/notindex-h2']",
      ],
    },
  }
)
assert_lib('scope: hierarchy resolution works across files with directories and magic plural',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir/notindex]
\\Include[subdir/notindex2]
`,
      'subdir/notindex.bigb': `= Notindex

\\x[dogs]{magic}
`,
     'subdir/notindex2.bigb': `= Notindex2

== Dog
`,
    },
  }
)
assert_lib('scope: link from non subdir scope to subdir scope works',
  // https://github.com/ourbigbook/ourbigbook/issues/284
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex/notindex2]
`,
      'notindex.bigb': `= Notindex
{scope}

<notindex2>[notindex to notindex2]

== Notindex 2

<notindex2>[notindex 2 to notindex2]
`,
     'notindex/notindex2.bigb': `= Notindex2
`,
    },
    assert_xpath: {
      'notindex.html': [
        "//x:div[@class='p']//x:a[@href='notindex/notindex2.html' and text()='notindex to notindex2']",
        "//x:div[@class='p']//x:a[@href='notindex/notindex2.html' and text()='notindex 2 to notindex2']",
      ]
    },
  }
)
assert_lib('scope: synonymNoScope',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

<Under scope>{id=toplevel-to-under-scope}

<Another synonym>{id=toplevel-to-another-synonym}

== My scope
{scope}

=== Under scope

= In Scope
{synonymNoScope}

= Under scope
{synonymNoScope}

= Another synonym
{synonymNoScope}
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:a[@id='toplevel-to-under-scope' and @href='#my-scope/under-scope' and text()='Under scope']",
        "//x:a[@id='toplevel-to-another-synonym' and @href='#my-scope/under-scope' and text()='Another synonym']",
      ]
    },
  }
)
assert_lib('x: ref_prefix gets appended to absolute targets',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
      ref_prefix: 'subdir',
    },
    filesystem: {
      'subdir/index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'subdir/notindex.bigb': `= Notindex

== Scope
{scope}

=== Notindex2

\\x[/notindex2][scope/notindex2 to notindex2]
`,
     'subdir/notindex2.bigb': `= Notindex2
`,
    },
    assert_xpath: {
      'subdir/notindex.html': [
        "//x:div[@class='p']//x:a[@href='notindex2.html' and text()='scope/notindex2 to notindex2']",
      ],
      'subdir/notindex2.html': [
        //`//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html']`,
      ],
    },
  }
)
assert_lib(
  'x: link to image in another file after link to the toplevel header of that file does not blow up',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[img.jpg]{title=My image toplevel}

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\x[toplevel]

\\x[image-my-image-toplevel]
`,
      'img.jpg': '',
    },
  }
)
assert_lib('x: split renders by default links back to nosplit render of another header in the same file',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= tmp

<tmp 2>[toplevel to tmp 2]

== tmp 2
`
    },
    assert_xpath: {
      'split.html': [
        "//x:div[@class='p']//x:a[@href='index.html#tmp-2' and text()='toplevel to tmp 2']",
      ],
    },
    convert_opts: { split_headers: true },
  },
)
assert_lib('x: redirect from cirosantilli.com to ourbigbook.com',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= tmp

<tmp 2>[tmp to tmp 2]

<tmp2>[tmp to tmp2]

<tmp2 2>[tmp to tmp2 2]

\\Include[tmp2]

== tmp 2
`,
      'tmp2.bigb': `= tmp2

== tmp2 2
`,
    },
    convert_opts: {
      htmlXExtension: false,
      split_headers: true,
      ourbigbook_json: {
        toSplitHeaders: true,
        xPrefix: 'https://ourbigbook.com/cirosantilli/',
      },
    },
    assert_xpath: {
      'index.html': [
        "//x:div[@class='p']//x:a[@href='#tmp-2' and text()='tmp to tmp 2']",
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/cirosantilli/tmp2' and text()='tmp to tmp2']",
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/cirosantilli/tmp2-2' and text()='tmp to tmp2 2']",
      ],
    },
    assert_not_xpath: {
      'index.html': [
        xpath_header_split(1, 'tmp', 'tmp.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      'split.html': [
        xpath_header_split(1, 'tmp', 'index.html', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
    },
  },
)
assert_lib('x: disambiguate shows in ancestors',
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

== With dis
{disambiguate=mydis}

=== Without dis
`,
    },
    assert_xpath: {
      [`without-dis.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']` +
          `//x:a[@href='index.html#with-dis-mydis' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0' and text()='With dis (mydis)']`
        ,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']` +
          `//x:a[@href='index.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='1']`,
      ],
    },
  }
)
assert_lib('x: disambiguate shows in incoming links',
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

== With dis
{disambiguate=mydis}

<without dis>

=== Without dis
`,
    },
    assert_xpath: {
      [`without-dis.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']` +
          `//x:a[@href='index.html#with-dis-mydis' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0' and text()='With dis (mydis)']`
        ,
      ],
    },
  }
)
assert_lib('x: disambiguate shows in breadcrumb',
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

== With dis
{disambiguate=mydis}

<without dis>

=== Without dis
`,
    },
    assert_xpath: {
      [`without-dis.html`]: [
        `//x:div[@class='h top']` +
          `//x:div[@class='nav ancestors']` +
          `//x:a[@href='index.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`
        ,
        `//x:div[@class='h top']` +
          `//x:div[@class='nav ancestors']` +
          `//x:a[@href='index.html#with-dis-mydis' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='1' and text()=' With dis (mydis)']`
        ,
      ],
    },
  }
)
assert_lib(`x: disambiguate shows in {full} links but title2 doesn't`,
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

<With dis (My dis)>{id=dut}{full}

== With dis
{disambiguate=My dis}
{title2=My Title 2}
`,
    },
    assert_xpath: {
      [`index.html`]: [
        `//x:a[@id='dut' and text()='Section "With dis (My dis)"']`
      ],
    },
  }
)

// Subdir.
assert_lib('header: subdir argument basic',
  // This was introduced to handle Web uploads without path: API parameter.
  // But in the end for some reason we ended up sticking with the path parameter to start with.
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\x[asdf/qwer/notindex2][notindex to notindex2]

\\x[asdf/qwer/notindex2-2][notindex to notindex2 2]
`,
      'notindex2.bigb': `= Notindex2
{subdir=asdf/qwer}

== Notindex2 2
`,
      // TODO get rid of this.
      // Includes to subdir headers don't work obviously:
      //  \\Include[asdf/qwer/notindex2]
      // fails with:
      // error: notindex.bigb:7:1: could not find include: "asdf/qwer/notindex2"
      'ourbigbook.json': '{ "lint": { "filesAreIncluded": false } }',
    },
    assert_xpath: {
      'notindex.html': [
        "//x:div[@class='p']//x:a[@href='notindex2.html' and text()='notindex to notindex2']",
        "//x:div[@class='p']//x:a[@href='notindex2.html#notindex2-2' and text()='notindex to notindex2 2']",
      ]
    },
  }
)

// Headers.
// \H
assert_lib_ast('header: simple',
  `\\H[1][My header]

\\H[2][My header 2]

\\H[3][My header 3]

\\H[4][My header 4]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('My header')]}),
    a('H', undefined, {level: [t('2')], title: [t('My header 2')]}),
    a('H', undefined, {level: [t('3')], title: [t('My header 3')]}),
    a('H', undefined, {level: [t('4')], title: [t('My header 4')]}),
  ],
  {
    assert_xpath_stdout: [
      // The toplevel header does not have any numerical prefix, e.g. "1. My header",
      // it is just "My header".
      xpath_header(1, 'notindex', "x:a[@href='notindex-split.html' and text()='My header']"),
      xpath_header(2, 'my-header-2', "x:a[@href='my-header-2.html' and text()='My header 2']"),
    ],
    assert_xpath: {
      'my-header-2.html': [
        // The toplevel split header does not get a numerical prefix.
        xpath_header(1, 'my-header-2', "x:a[@href='' and text()='My header 2']"),
      ],
      'my-header-3.html': [
        // The toplevel split header does not get a numerical prefix.
        xpath_header(1, 'my-header-3', "x:a[@href='' and text()='My header 3']"),
      ],
    },
    convert_opts: { split_headers: true },
    input_path_noext: 'notindex',
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
    },
    convert_before_norender: ['index.bigb', 'notindex.bigb'],
  },
)
assert_lib_ast('header: and implicit paragraphs',
  `\\H[1][My header 1]

My paragraph 1.

\\H[2][My header 2]

My paragraph 2.
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('My header 1')]}),
    a('P', [t('My paragraph 1.')]),
    a('H', undefined, {level: [t('2')], title: [t('My header 2')]}),
    a('P', [t('My paragraph 2.')]),
  ]
)
const header_7_expect = [
  a('H', undefined, {level: [t('1')], title: [t('1')]}),
  a('H', undefined, {level: [t('2')], title: [t('2')]}),
  a('H', undefined, {level: [t('3')], title: [t('3')]}),
  a('H', undefined, {level: [t('4')], title: [t('4')]}),
  a('H', undefined, {level: [t('5')], title: [t('5')]}),
  a('H', undefined, {level: [t('6')], title: [t('6')]}),
  a('H', undefined, {level: [t('7')], title: [t('7')]}),
];
assert_lib_ast('header: 7 sane',
  `\\H[1][1]

\\H[2][2]

\\H[3][3]

\\H[4][4]

\\H[5][5]

\\H[6][6]

\\H[7][7]
`,
  header_7_expect
)
assert_lib_ast('header: 7 shorthand',
  // https://github.com/ourbigbook/ourbigbook/issues/32
  `= 1

== 2

=== 3

==== 4

===== 5

====== 6

======= 7
`,
  header_7_expect
)
assert_lib_ast('header: 7 parent',
  `= 1

= 2
{parent=1}

= 3
{parent=2}

= 4
{parent=3}

= 5
{parent=4}

= 6
{parent=5}

= 7
{parent=6}
`,
  header_7_expect
)
assert_lib_ast('header: parent does title to ID conversion',
  `= 1

= a b%c \`d\`
{parent=1}

= 3
{parent=a b%c \`d\`}
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('1')]}),
    a(
      'H',
      undefined,
      {
        level: [t('2')],
        title: [
          t('a b%c '),
          a('c', [t('d')]),
        ],
      },
      {
        id: 'a-b-percent-c-d'
      }
    ),
    a('H', undefined, {level: [t('3')], title: [t('3')]}),
  ],
)
assert_lib_error('header: with parent argument must have level equal 1',
  `= 1

== 2
{parent=1}
`,
  3, 1
)
assert_lib_error('header: parent cannot be an older id of a level',
  `= 1

== 2

== 2 2

= 3
{parent=2}
`,
  8, 1
)
for (const parent of ['child', '/old/child']) {
  assert_lib_error(`header: parent cannot return to a closed deeper branch ${parent}`,
    `= Top

== Old
{scope}

=== Child

== New

= Last
{parent=${parent}}
`,
    11, 1,
  )
}
assert_lib_error('header: header inside parent',
  `= 1

= 2
{parent=1

== 3
}
`,
  6, 1, undefined,
  {
    error_message: 'headers (\\H) must be directly at document toplevel, not as children of other elements. Parent was instead: \\H'
  }
)
assert_lib_error('header: child argument to id that does not exist gives an error',
  `= 1
{child=2}
{child=3}

== 2
`,
  3, 1, undefined,
  { convert_opts: { ourbigbook_json: { enableArg: { 'H': { 'child': true } } } } },
)
assert_lib_error('header: tag argument to id that does not exist gives an error',
  `= 1
{tag=2}
{tag=3}

== 2
`,
  3, 1
)
assert_lib('header: tag and child argument does title to ID conversion',
  {
    convert_dir: true,
    convert_opts: { ourbigbook_json: { enableArg: { 'H': { 'child': true } } } },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= 1

== a b%c \`d\`
{child=d e%f}

== 3
{tag=a b%c \`d\`}

== d e%f
`,
    },
  }
)
assert_lib_error('header: child and synonym arguments are incompatible',
  // This almost worked, but "Other children" links were not showing.
  // Either we support it fully, or it blows up clearly, this immediately
  // confused me a bit on cirosantilli.com.
  `= 1

= 1 2
{synonym}
{child=2}

== 2
`,
  5, 1
)
assert_lib_error('header: tag and synonym arguments are incompatible',
  `= 1

= 1 2
{synonym}
{tag=2}

== 2
`,
  5, 1
)
for (const synonymArg of ['synonym', 'synonymNoScope']) {
  for (const [name, content] of [
    ['paragraph', 'Section body.'],
    ['inline macro', '\\b[Section body.]'],
    ['list', '* Item'],
    ['code block', '\\C[code]'],
  ]) {
    assert_lib_error(`header: ${synonymArg} cannot follow ${name}`,
      `= Header\n\n${content}\n\n= Alias\n{${synonymArg}}\n`,
      5, 1,
    )
  }
}
assert_lib_ast('header: consecutive synonyms follow a formatted header with arguments',
  '= Header \\i[title]\n{scope}\n\n= Alias\n{synonym}\n\n= Other alias\n{synonymNoScope}\n\nBody.\n',
  undefined,
)
assert_lib_error('header: synonym cannot follow content after another synonym',
  '= Header\n\n= Alias\n{synonym}\n\nBody.\n\n= Other alias\n{synonym}\n',
  8, 1,
)
assert_lib_error('header: synonym without preceeding header fails gracefully',
  `asdf

= qwer
{synonym}
`,
  4, 1
)
//// This would be the ideal behaviour, but I'm lazy now.
//// https://github.com/ourbigbook/ourbigbook/issues/200
//assert_lib_ast('full link to synonym renders the same as full link to the main header',
//  `= 1
//
//\\Q[\\x[1-3]{full}]
//
//== 1 2
//
//= 1 3
//{synonym}
//`,
//  undefined,
//  {
//    assert_xpath_stdout: [
//      "//x:blockquote//x:a[@href='#1-2' and text()='Section 1. \"1 2\"']",
//    ],
//  }
//);
// This is not the ideal behaviour, the above test would be the ideal.
// But it will be good enough for now.
// https://github.com/ourbigbook/ourbigbook/issues/200
assert_lib_ast('header: title2 full link to synonym with title2 does not get dummy empty parenthesis',
  `= 1

\\Q[\\x[1-3]{full}]

== 1 2

= 1 3
{synonym}
{title2}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:blockquote//x:a[@href='#1-2' and text()='Section \"1 3\"']",
    ],
  }
)
assert_lib_ast('header: title2 shows next to title',
  `= Asdf
{title2=qwer}
{title2=zxcv}
`,
  undefined,
  {
    assert_xpath_stdout: [
      xpath_header(1, 'asdf', "x:a[@href='' and text()='Asdf ']//x:span[text()='(qwer, zxcv)']"),
    ],
  }
)
assert_lib_error('header: title2 of synonym must be empty',
  `= 1

= 1 2
{synonym}
{title2=asdf}
`,
  // 5, 9 would be better, pointing to the start of asdf
  5, 1
)
assert_lib_error('header: title2 of synonym cannot be given multiple times',
  `= 1

= 1 2
{synonym}
{title2}
{title2}
`,
  // 6, 1 would be better, pointing to second title2
  5, 1
)
assert_lib('header: synonym basic',
  // https://github.com/ourbigbook/ourbigbook/issues/114
  {
    convert_opts: {
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== h2

= My h2 synonym
{c}
{synonym}

\\x[h2]

\\x[my-h2-synonym]

\\x[my-notindex-h2-synonym]

= h3 parent
{parent=h2}
`,
      'notindex.bigb': `= Notindex

== Notindex h2

= My notindex h2 synonym
{synonym}
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:div[@class='p']//x:a[@href='#h2' and text()='h2']",
        "//x:div[@class='p']//x:a[@href='#h2' and text()='My h2 synonym']",
        // Across files to test sqlite db.
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='my notindex h2 synonym']",
      ],
      'h2.html': [
        // It does not generate a split header for `My h2 synonym`.
        "//x:div[@class='p']//x:a[@href='index.html#h2' and text()='h2']",
      ],
      //// Redirect generated by synonym.
      //'my-h2-synonym.html': [
      //  "//x:script[text()=\"location='index.html#h2'\"]",
      //],
      // Redirect generated by synonym.
      //'my-notindex-h2-synonym.html': [
      //  "//x:script[text()=\"location='notindex.html#notindex-h2'\"]",
      //],
    }
  }
)
assert_lib('header: synonym in splitDefault',
  // https://github.com/ourbigbook/ourbigbook/issues/225
  {
    convert_opts: {
      split_headers: true,
    },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel
{splitDefault}

== h2

= My h2 synonym
{c}
{synonym}

== h2 2

\\x[my-h2-synonym][h2 2 to my h2 synonym]
`,
    },
    assert_xpath: {
      'h2-2.html': [
        "//x:div[@class='p']//x:a[@href='h2.html' and text()='h2 2 to my h2 synonym']",
      ],
    }
  }
)
assert_lib('header: link to synonym toplevel does not have fragment',
  // https://docs.ourbigbook.com/todo/links-to-synonym-header-have-fragment
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

<notindex>

<notindex 2>

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

= Notindex 2
{synonym}
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='notindex']",
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='notindex 2']",
      ],
    }
  }
)
const header_id_new_line_expect =
  [a('H', undefined, {level: [t('1')], title: [t('aa')], id: [t('bb')]})];
assert_lib_ast('header id new line sane',
  '\\H[1][aa]\n{id=bb}',
  header_id_new_line_expect,
)
assert_lib_ast('header id new line shorthand no trailing elment',
  '= aa\n{id=bb}',
  header_id_new_line_expect,
)
assert_lib_ast('header id new line shorthand trailing element',
  '= aa \\c[bb]\n{id=cc}',
  [a('H', undefined, {
      level: [t('1')],
      title: [
        t('aa '),
        a('c', [t('bb')]),
      ],
      id: [t('cc')],
  })],
)
assert_lib_error('header: level must be an integer', '\\H[a][b]\n', 1, 3);
assert_lib_error('header: non integer h2 header level does not throw',
  `\\H[1][h1]

\\H[][h2 1]

\\H[2][h2 2]

\\H[][h2 3]
`, 3, 3);
assert_lib_error('header: non integer h1 header level does not throw',
  `\\H[][h1]
`, 1, 3);
assert_lib_error('header: must be an integer empty', '\\H[][b]\n', 1, 3);
assert_lib_error('header: must not be zero', '\\H[0][b]\n', 1, 3);
assert_lib_error('header: skip level is an error', '\\H[1][a]\n\n\\H[3][b]\n', 3, 3);
const header_numbered_input = `= tmp

\\Q[
\\x[tmp]{full}

\\x[tmp-2]{full}

\\x[tmp-3]{full}

\\x[tmp-4]{full}

\\x[tmp-5]{full}

\\x[tmp-6]{full}

\\x[tmp-7]{full}

\\x[tmp-8]{full}
]

== tmp 2

=== tmp 3
{numbered=0}

==== tmp 4

===== tmp 5

====== tmp 6
{numbered}

======= tmp 7

======== tmp 8

== tmp 2 2

=== tmp 2 2 3
`
assert_lib('header: numbered argument',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': header_numbered_input,
      'ourbigbook.json': '{ "h": { "numbered": true } }',
    },
    assert_xpath: {
      'index.html': [
        "//x:blockquote//x:a[@href='#tmp-2' and text()='Section 1. \"tmp 2\"']",
        "//x:blockquote//x:a[@href='#tmp-4' and text()='Section \"tmp 4\"']",
        "//x:blockquote//x:a[@href='#tmp-8' and text()='Section 1.1. \"tmp 8\"']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2' and text()='tmp 2']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='#tmp-3' and text()='tmp 3']",
        "//*[@id='-/toc']//x:a[@href='#tmp-3']//x:i[@class='n' and text()='1.1. ']",
        "//*[@id='-/toc']//x:a[@href='#tmp-4' and text()='tmp 4']",
        "//*[@id='-/toc']//x:a[@href='#tmp-5' and text()='tmp 5']",
        "//*[@id='-/toc']//x:a[@href='#tmp-6' and text()='tmp 6']",
        "//*[@id='-/toc']//x:a[@href='#tmp-7' and text()='tmp 7']",
        "//*[@id='-/toc']//x:a[@href='#tmp-7']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='#tmp-8' and text()='tmp 8']",
        "//*[@id='-/toc']//x:a[@href='#tmp-8']//x:i[@class='n' and text()='1.1. ']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2' and text()='tmp 2 2']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2']//x:i[@class='n' and text()='2. ']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2-3' and text()='tmp 2 2 3']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2-3']//x:i[@class='n' and text()='2.1. ']",
      ],
      'tmp-6.html': [
        "//*[@id='-/toc']//x:a[@href='index.html#tmp-7' and text()='tmp 7']",
        "//*[@id='-/toc']//x:a[@href='index.html#tmp-7']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='index.html#tmp-8' and text()='tmp 8']",
        "//*[@id='-/toc']//x:a[@href='index.html#tmp-8']//x:i[@class='n' and text()='1.1. ']",
      ],
      'tmp-7.html': [
        "//*[@id='-/toc']//x:a[@href='index.html#tmp-8' and text()='tmp 8']",
        "//*[@id='-/toc']//x:a[@href='index.html#tmp-8']//x:i[@class='n' and text()='1. ']",
      ],
    },
    assert_not_xpath: {
      'index.html': [
        "//*[@id='-/toc']//x:a[@href='#tmp-4']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-5']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-6']//x:i[@class='n']",
      ]
    },
    convert_opts: { split_headers: true },
  },
)
assert_lib('header: numbered ourbigbook.json',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': header_numbered_input,
    },
    assert_xpath: {
      'index.html': [
        "//x:blockquote//x:a[@href='#tmp-2' and text()='Section \"tmp 2\"']",
        "//x:blockquote//x:a[@href='#tmp-4' and text()='Section \"tmp 4\"']",
        "//x:blockquote//x:a[@href='#tmp-8' and text()='Section 1.1. \"tmp 8\"']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2' and text()='tmp 2']",
        "//*[@id='-/toc']//x:a[@href='#tmp-3' and text()='tmp 3']",
        "//*[@id='-/toc']//x:a[@href='#tmp-4' and text()='tmp 4']",
        "//*[@id='-/toc']//x:a[@href='#tmp-5' and text()='tmp 5']",
        "//*[@id='-/toc']//x:a[@href='#tmp-6' and text()='tmp 6']",
        "//*[@id='-/toc']//x:a[@href='#tmp-7' and text()='tmp 7']",
        "//*[@id='-/toc']//x:a[@href='#tmp-7']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='#tmp-8' and text()='tmp 8']",
        "//*[@id='-/toc']//x:a[@href='#tmp-8']//x:i[@class='n' and text()='1.1. ']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2' and text()='tmp 2 2']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2-3' and text()='tmp 2 2 3']",
      ],
      'tmp-6.html': [
        //"//*[@id='-/toc']//x:a[@href='index.html#tmp-7' and text()='1. tmp 7']",
        //"//*[@id='-/toc']//x:a[@href='index.html#tmp-8' and text()='1.1. tmp 8']",
      ],
      'tmp-7.html': [
        //"//*[@id='-/toc']//x:a[@href='index.html#tmp-8' and text()='1. tmp 8']",
      ],
    },
    assert_not_xpath: {
      'index.html': [
        "//*[@id='-/toc']//x:a[@href='#tmp-2']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-3']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-4']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-5']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-6']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#tmp-2-2-3']//x:i[@class='n']",
      ],
    },
    convert_opts: {
      split_headers: true,
      ourbigbook_json: { h: { numbered: false } }
    }
  },
)
assert_lib('header: splitDefault on ourbigbook.json',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
      ourbigbook_json: { h: { splitDefault: true } }
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== h2
`,
      'notindex.bigb': `= Notindex

== Notindex h2
`
    },
    assert_xpath: {
      'index.html': [
        "//*[@id='-/toc']//x:a[@href='notindex.html' and text()='Notindex']",
        "//*[@id='-/toc']//x:a[@href='notindex-h2.html' and text()='Notindex h2']",
      ],
      'notindex.html': [
        "//*[@id='-/toc']//x:a[@href='notindex-h2.html' and text()='Notindex h2']",
      ],
    },
  },
)
assert_lib('header: file argument works',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      'index.bigb': `= Toplevel

== path/to
{file}

My directory

== path/to/my-file.txt
{file}

My txt

== path/to/my-file.png
{file}

My png

== path/to/my-file.mp4
{file}

My mp4

== Path to YouTube
{file=https://www.youtube.com/watch?v=YeFzeNAHEhU}

My youtube
`,
      'path/to/my-file.txt': `My Line 1

My Line 2
`,
      'path/to/my-file.png': '',
      'path/to/my-file.mp4': '',
    },
    assert_xpath: {
      'index.html': [
        // == path/to breadcrumb and contents
        `//x:a[@href='-/dir/index.html' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to__']`,
        `//x:a[@href='-/dir/path/index.html' and text()='path' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to__path']`,
        `//x:a[@href='-/dir/path/to/index.html' and text()='to' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to__path/to']`,
        "//x:div[@class='p' and text()='My directory']",

        // == path/to/my-file.txt breadcrumb and contents
        `//x:a[@href='-/dir/index.html' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to/my-file.txt__']`,
        `//x:a[@href='-/dir/path/index.html' and text()='path' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to/my-file.txt__path']`,
        `//x:a[@href='-/dir/path/to/index.html' and text()='to' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to/my-file.txt__path/to']`,
        `//x:a[@href='-/raw/path/to/my-file.txt' and text()='my-file.txt' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to/my-file.txt__path/to/my-file.txt']`,
        // Don't know how to include newlines in xPath!
        "//x:code[starts-with(text(), 'My Line 1')]",
        "//x:div[@class='p' and text()='My txt']",

        "//x:a[@href='-/raw/path/to/my-file.png' and text()='my-file.png']",
        "//x:img[@src='-/raw/path/to/my-file.png']",
        "//x:div[@class='p' and text()='My png']",

        "//x:a[@href='-/raw/path/to/my-file.mp4' and text()='my-file.mp4']",
        "//x:video[@src='-/raw/path/to/my-file.mp4']",
        "//x:div[@class='p' and text()='My mp4']",

        "//x:a[@href='https://www.youtube.com/watch?v=YeFzeNAHEhU' and text()='www.youtube.com/watch?v=YeFzeNAHEhU']",
        "//x:iframe[@src='https://www.youtube.com/embed/YeFzeNAHEhU']",
        "//x:div[@class='p' and text()='My youtube']",
      ]
    },
  },
)
assert_lib('header: file argument that is the last header adds the preview',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= h1

== path/to/my-file.png
{file}
`,
      'path/to/my-file.png': '',
    },
    assert_xpath: {
      'index.html': [
        "//x:a[@href='-/raw/path/to/my-file.png' and text()='my-file.png']",
        "//x:img[@src='-/raw/path/to/my-file.png']",
      ]
    }
  },
)
assert_lib('header: file argument ignores text files on nosplit if they are too large',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      'index.bigb': `= Toplevel

== small.txt
{file}

== big.txt
{file}
`,
      'small.txt': 'aaaa',
      'big.txt': 'b'.repeat(ourbigbook.FILE_PREVIEW_MAX_SIZE + 1),
    },
    assert_xpath: {
      'index.html': [
        `//x:pre//x:code[text()='aaaa']`,
      ],
      [`${ourbigbook.FILE_PREFIX}/small.txt.html`]: [
        `//x:pre//x:code[text()='aaaa']`,
      ],
      [`${ourbigbook.FILE_PREFIX}/big.txt.html`]: [
        // Always show on split headers however.
        `//x:pre//x:code[starts-with(text(), 'bbbb')]`,
      ],
    },
    assert_not_xpath: {
      'index.html': [
        `//x:pre//x:code[starts-with(text(), 'bbbb')]`,
      ],
    }
  },
)
assert_lib('header: file argument in subdir',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[path/to/notindex]
`,
      'path/to/notindex.bigb': `= notindex

<my-file.txt>{file}

== my-file.txt
{file}
`,
      'path/to/my-file.txt': `My Line 1

My Line 2
`,
    },
    assert_xpath: {
      [`path/to/notindex.html`]: [
        `//x:div[@class='p']//x:a[@href='#${ourbigbook.FILE_PREFIX}/my-file.txt' and text()='path/to/my-file.txt']`,
        // Maybe ID should be full path for _file. It's 3AM and I don't have the brains for this kind of stuff now.
        xpath_header(2, `${ourbigbook.FILE_PREFIX}/my-file.txt`, `x:a[@href='#${ourbigbook.FILE_PREFIX}/my-file.txt' and text()='path/to/my-file.txt']`),
      ],
    }
  },
)
assert_lib('header: file argument in _file directory toplevel header',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

<path/to/my-file.txt>{file}{id=toplevel-to-txt}

\\Include[-/file/path/to/my-file.txt]
\\Include[-/file/path/to/my-file.png]
`,
      [`${ourbigbook.FILE_PREFIX}/path/to/my-file.txt.bigb`]: `= my-file.txt
{file}

My txt.
`,
      [`${ourbigbook.FILE_PREFIX}/path/to/my-file.png.bigb`]: `= my-file.png
{file}

My png txt.

\\a[my-file.png]
`,
      'path/to/my-file.txt': `My Line 1

My Line 2
`,
      'path/to/my-file.png': `aaaa`,
    },
    assert_xpath: {
      [`index.html`]: [
        // TODO text() should show path/to/my-file.txt. Maybe this could likely be factored out with
        // the existing header handling code that adds full path to h1.
        `//x:a[@id='toplevel-to-txt' and @href='${ourbigbook.FILE_PREFIX}/path/to/my-file.txt.html' and text()='my-file.txt']`,
      ],
      [`${ourbigbook.FILE_PREFIX}/path/to/my-file.txt.html`]: [
        "//x:a[@href='../../../../-/raw/path/to/my-file.txt' and text()='my-file.txt']",
        // We actually get the full path always on the title of a {file} header.
        "//x:h1//x:a[text()='path/to/my-file.txt']",
        "//x:div[@class='p' and text()='My txt.']",
        // Don't know how to include newlines in xPath!
        "//x:code[starts-with(text(), 'My Line 1')]",
        `//x:a[@href='../../../../${ourbigbook.DIR_PREFIX}/index.html' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,
        `//x:a[@href='../../../../${ourbigbook.DIR_PREFIX}/path/index.html' and text()='path' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to/my-file.txt__path']`,
        `//x:a[@href='../../../../${ourbigbook.DIR_PREFIX}/path/to/index.html' and text()='to' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/path/to/my-file.txt__path/to']`,
      ],
      [`${ourbigbook.FILE_PREFIX}/path/to/my-file.png.html`]: [
        "//x:img[@src='../../../../-/raw/path/to/my-file.png']",
      ],
    }
  },
)
assert_lib('header: ID defined inside _file directory does not receive _file scope',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[dut-to]{id=dut-from}

\\Include[-/file/path/to/myfile.txt]
`,
      [`${ourbigbook.FILE_PREFIX}/path/to/myfile.txt.bigb`]: `= myfile.txt
{file}

\\i[dut to]{id=dut-to}
`,
      'path/to/myfile.txt': `file content\n`,
    },
    assert_xpath: {
      [`index.html`]: [
        `//x:a[@id='dut-from' and @href='${ourbigbook.FILE_PREFIX}/path/to/myfile.txt.html#dut-to']`,
      ],
    }
  },
)
assert_lib(
  'header: file argument to a toplevel file that does not exist fails gracefully',
  {
    filesystem: {
      'index.bigb': `= Toplevel

== dont-exist
{file}
`,
    },
    convert_dir: true,
    assert_check_db_errors: 1,
  }
)

assert_lib_ast('header: escape shorthand header at start of document',
  '\\= a',
  [a('P', [t('= a')])],
)
assert_lib('header: toplevel argument',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      'index.bigb': `= Toplevel

<h 1>[toplevel to h 1]

<h 1 1>[toplevel to h 1 1]

<h 1 1 1>[toplevel to h 1 1 1]

<image 1 1 1>[toplevel to image 1 1 1]

<h 1 1 1 1>[toplevel to h 1 1 1 1]

<h 1 1 1 1 1>[toplevel to h 1 1 1 1 1]

<h 1 1 1 1 1 1>[toplevel to h 1 1 1 1 1 1]

<h 2>[toplevel to h 2]

<h 2/h 2 1>[toplevel to h 2 1]

<h 2/h 2 1 1>[toplevel to h 2 1 1]

<h 2/h 2 1 1 1>[toplevel to h 2 1 1 1]

<notindex>[toplevel to notindex]

<notindex 1>[toplevel to notindex 1]

<notindex 1 1>[toplevel to notindex 1 1]

<notindex 1 1 1>[toplevel to notindex 1 1 1]

== h 1

=== h 1 1
{toplevel}

==== h 1 1 1

\\Image[asdf.png]{title=1 1 1}{external}

\\Include[notindex]

===== h 1 1 1 1

====== h 1 1 1 1 1
{toplevel}

======= h 1 1 1 1 1 1

======= h 1 1 1 1 1 2

====== h 1 1 1 1 2

==== h 1 1 2

== h 2
{scope}

=== h 2 1

==== h 2 1 1
{toplevel}

===== h 2 1 1 1
`,
      'notindex.bigb': `= Notindex

== Notindex 1

=== Notindex 1 1
{toplevel}

==== Notindex 1 1 1
`
    },
    assert_xpath: {
      'index.html': [
        // Same as without toplevel sanity checks.
        xpath_header(1, ''),
        xpath_header(2, 'h-1'),
        "//x:div[@class='p']//x:a[@href='#h-1' and text()='toplevel to h 1']",
        "//x:div[@class='p']//x:a[@href='#h-2' and text()='toplevel to h 2']",
        "//x:div[@class='p']//x:a[@href='#h-2/h-2-1' and text()='toplevel to h 2 1']",
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='toplevel to notindex']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-1' and text()='toplevel to notindex 1']",
        "//x:div[@class='p']//x:a[@href='notindex-1-1.html' and text()='toplevel to notindex 1 1']",
        "//x:div[@class='p']//x:a[@href='notindex-1-1.html#notindex-1-1-1' and text()='toplevel to notindex 1 1 1']",
        "//*[@id='-/toc']//x:a[@href='#h-1' and text()='h 1']",
        "//*[@id='-/toc']//x:a[@href='h-1-1.html' and text()='h 1 1']",
        "//*[@id='-/toc']//x:a[@href='h-1-1.html#h-1-1-1' and text()='h 1 1 1']",

        // Modified by toplevel.
        "//x:div[@class='p']//x:a[@href='h-1-1.html' and text()='toplevel to h 1 1']",
        "//x:div[@class='p']//x:a[@href='h-1-1.html#h-1-1-1' and text()='toplevel to h 1 1 1']",
        "//x:div[@class='p']//x:a[@href='h-1-1.html#image-1-1-1' and text()='toplevel to image 1 1 1']",
        "//x:div[@class='p']//x:a[@href='h-1-1.html#h-1-1-1-1' and text()='toplevel to h 1 1 1 1']",
        "//x:div[@class='p']//x:a[@href='h-1-1-1-1-1.html' and text()='toplevel to h 1 1 1 1 1']",
        "//x:div[@class='p']//x:a[@href='h-1-1-1-1-1.html#h-1-1-1-1-1-1' and text()='toplevel to h 1 1 1 1 1 1']",
        "//x:div[@class='p']//x:a[@href='h-2/h-2-1-1.html' and text()='toplevel to h 2 1 1']",
        "//x:div[@class='p']//x:a[@href='h-2/h-2-1-1.html#h-2-1-1-1' and text()='toplevel to h 2 1 1 1']",

        //// How it would be without toplevel.
        //xpath_header(3, 'h-1-1'),
        //xpath_header(4, 'h-1-1-1'),
        //xpath_header(5, 'h-1-1-1-1'),
        //xpath_header(6, 'h-1-1-1-1-1'),
        //xpath_header(7, 'h-1-1-1-1-1-1'),
        //"//x:div[@class='p']//x:a[@href='#h-1-1' and text()='toplevel to h 1 1']",
        //"//x:div[@class='p']//x:a[@href='#h-1-1-1' and text()='toplevel to h 1 1 1']",
        //"//x:div[@class='p']//x:a[@href='#h-1-1-1-1' and text()='toplevel to h 1 1 1 1']",
        //"//x:div[@class='p']//x:a[@href='#h-1-1-1-1-1' and text()='toplevel to h 1 1 1 1 1']",
        //"//x:div[@class='p']//x:a[@href='#h-1-1-1-1-1-1' and text()='toplevel to h 1 1 1 1 1 1']",
      ],
      'h-1-1.html': [
        xpath_header(1, 'h-1-1'),
        xpath_header(2, 'h-1-1-1'),
        xpath_header(3, 'h-1-1-1-1'),
      ],
      'h-1-1-split.html': [
        xpath_header(1, 'h-1-1'),
      ],
      'h-1-1-1-1-1.html': [
        xpath_header(1, 'h-1-1-1-1-1'),
        xpath_header(2, 'h-1-1-1-1-1-1'),
      ],
      'h-2/h-2-1-1.html': [
        xpath_header(1, 'h-2-1-1'),
        xpath_header(2, 'h-2-1-1-1'),
      ],
      'h-2/h-2-1-1-split.html': [
        xpath_header(1, 'h-2-1-1'),
      ],
      'notindex.html': [
        xpath_header(1, 'notindex'),
        xpath_header(2, 'notindex-1'),
      ],
      'notindex-1-1.html': [
        xpath_header(1, 'notindex-1-1'),
        xpath_header(2, 'notindex-1-1-1'),
      ],
      'notindex-1-1-split.html': [
        xpath_header(1, 'notindex-1-1'),
      ],
    },
    assert_not_xpath: {
      'index.html': [
        xpath_header(4, 'h-1-1-1'),
        xpath_header(5, 'h-1-1-1-1'),
        xpath_header(6, 'h-1-1-1-1-1'),
        xpath_header(7, 'h-1-1-1-1-1-1'),
      ],
      'h-1-1-split.html': [
        xpath_header(2, 'h-1-1-1'),
        xpath_header(3, 'h-1-1-1-1'),
      ],
      'h-2/h-2-1-1-split.html': [
        xpath_header(2, 'h-2-1-1-1'),
      ],
      'notindex.html': [
        xpath_header(3, 'notindex-1-1'),
        xpath_header(4, 'notindex-1-1-1'),
      ],
      'notindex-1-1-split.html': [
        xpath_header(2, 'notindex-1-1-1'),
      ],
    }
  },
)
assert_lib_ast('header: id of first header comes from the file name if not index',
  // https://docs.ourbigbook.com#the-id-of-the-first-header-is-derived-from-the-filename
  `= abc

\\x[notindex]
`,
  [
    a('H', undefined,
      {
        level: [t('1')],
        title: [t('abc')],
      },
      {
        id: 'notindex',
      }
    ),
    a('P', [
      a('x', undefined, {
        full: [t('0')],
        href: [t('notindex')],
      }),
    ]),
  ],
  {
    input_path_noext: 'notindex',
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
    },
    convert_before_norender: ['index.bigb', 'notindex.bigb'],
  },
)
for (const input_path of ['article.bigb', 'subdir/article.bigb', 'subdir/index.bigb']) {
  for (const render of [false, true]) {
    for (const id of ['other', 'article', '']) {
      assert_lib_error(`header: filename ID rejects explicit id: ${input_path}, render=${render}, id=${id}`,
        `= Article\n{id=${id}}\n`, 2, 1, input_path, {
          convert_opts: { input_path, render, path_sep: '/' },
          error_message: 'the first header cannot have an "id" argument because its ID is determined by the filename; remove {id=...} and rename the file instead',
        })
    }
  }
}
it('header: filename ID rejects explicit id in Markdown during extraction', async () => {
  const extra = {}
  await ourbigbook.convert(await markdownToOurbigbook('# Article\n{id=other}\n'), {
    input_path: 'article.md', render: false,
  }, extra)
  assert.strictEqual(extra.errors.length, 1)
  assert(extra.errors[0].message.includes('ID is determined by the filename'))
})
assert_lib_stdin('header: explicit id without a filename remains valid',
  '= Article\n{id=other}\n\n<other>\n', {
    assert_xpath_stdout: ["//x:div[@class='h top' and @id='other']"],
  })
assert_lib_stdin('header: explicit id on a later header remains valid',
  '= Article\n\n== Child\n{id=other}\n\n<other>\n', {
    convert_opts: { input_path: 'article.bigb' },
    assert_xpath_stdout: ["//x:div[@class='h' and @id='other']"],
  })
assert_lib_ast('header: id of first header is empty if index',
  `= abc

\\x[abc]
`,
  [
    a('H', undefined,
      {
        level: [t('1')],
        title: [t('abc')],
      },
      {
        id: '',
      }
    ),
    a('P', [
      a('x', undefined, {
        full: [t('0')],
        href: [t('abc')],
      }),
    ]),
  ],
  {
    convert_opts: {
      input_path: ourbigbook.INDEX_BASENAME_NOEXT + '.' + ourbigbook.OURBIGBOOK_EXT
    }
  },
)
assert_lib('header: README is a regular filename',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\x[README]{id=index-to-readme}

\\Include[README]
`,
      'README.bigb': `= README
{c}
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:a[@id='index-to-readme' and @href='README.html' and text()='README']",
      ],
      'README.html': [
        xpath_header(1, 'README'),
      ],
    },
  }
)
assert_lib_error('header: empty include in header title fails gracefully',
  // https://github.com/ourbigbook/ourbigbook/issues/195
  `= tmp

== \\Include
`,
  3, 4
)
assert_lib_error('header: empty x in header title fails gracefully',
  `= tmp

== a \\x
`,
  3, 6
)
assert_lib_error('header: forbid_multiheader option forbids multiple headers',
  `= h1

== h2
`,
  3, 1, 'index.bigb',
  {
    convert_opts: {
      forbid_multiheader: 'denied',
    },
    input_path_noext: 'index',
  }
)
assert_lib_stdin('header: forbid_multiheader option allows synonyms',
  `= h1

= h2
{synonym}
`,
  {
    convert_opts: {
      forbid_multiheader: 'denied',
    },
  }
)
assert_lib_error('header: forbid_multi_h1 option forbids multiple h1 headers',
  `= h1

= h1 1
`,
  3, 1, 'index.bigb',
  {
    convert_opts: { forbid_multi_h1: true },
    input_path_noext: 'index',
  }
)
assert_lib('header: forbid_multi_h1 option does not forbid multiple non-h1 headers',
  {
    convert_opts: { forbid_multi_h1: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= h1

== h2

== h2 2

=== h3
`,
    },
  }
)
assert_lib('header: forbid_multi_h1 option does not forbid synonym headers',
  {
    convert_opts: { forbid_multi_h1: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= h1

= h1 2
{synonym}
`,
    },
  }
)
assert_lib('header: forbid_multi_h1 option does not forbid h1 headers with parent',
  {
    convert_opts: { forbid_multi_h1: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= h1

= h2
{parent=}
`,
    },
  }
)
assert_lib_stdin('header: wiki argument without value adds a link to wikipedia based on the title',
  `= My topic
{wiki}
`,
  {
    assert_xpath_stdout: [
      "//x:a[@href='https://en.wikipedia.org/wiki/My_topic']",
    ]
  }
)
assert_lib_stdin('header: wiki argument with a value adds a link to wikipedia with that value',
  `= My topic
{wiki=Another_one}
`,
  {
    assert_xpath_stdout: [
      "//x:a[@href='https://en.wikipedia.org/wiki/Another_one']",
    ]
  }
)

for (const render of [false, true]) {
  for (const [name, title, args, wiki, line] of [
    ['underscores', 'My topic', '', 'My_topic', 2],
    ['spaces', 'My topic', '', 'My topic', 2],
    ['formatted title', 'My \\b[topic]', '', 'My_topic', 2],
    ['custom ID', 'My topic', '{id=custom}\n', 'My_topic', 3],
    ['disambiguation', 'My topic', '{disambiguate=Some meaning}\n', 'My_topic_(Some_meaning)', 3],
  ]) {
    assert_lib_error(`header: wiki rejects redundant explicit value: ${name}, render=${render}`,
      `= ${title}\n${args}{wiki=${wiki}}\n`, line, 1, undefined, {
        convert_opts: { render },
        error_message: 'redundant explicit wiki value: the header title already implies this Wikipedia page; use {wiki} instead',
      }
    )
  }
}
assert_lib_stdin('header: wiki implicit value includes disambiguation',
  '= My topic\n{disambiguate=Some meaning}\n{wiki}\n', {
    assert_xpath_stdout: ["//x:a[@href='https://en.wikipedia.org/wiki/My_topic_(Some_meaning)']"],
  }
)
assert_lib_stdin('header: wiki explicit value can omit disambiguation',
  '= My topic\n{disambiguate=Some meaning}\n{wiki=My_topic}\n', {
    assert_xpath_stdout: ["//x:a[@href='https://en.wikipedia.org/wiki/My_topic']"],
  }
)
assert_lib_stdin('header: wiki explicit value can link to a subsection',
  '= My topic\n{{wiki=My_topic#History}}\n', {
    assert_xpath_stdout: ["//x:a[@href='https://en.wikipedia.org/wiki/My_topic#History']"],
  }
)
it('header: wiki rejects redundant explicit values in Markdown during extraction', async function () {
  const extra = {}
  await ourbigbook.convert(await markdownToOurbigbook('# My **topic**\n{wiki=My_topic}\n'), {
    render: false,
  }, extra)
  assert.strictEqual(extra.errors.length, 1)
  assert.strictEqual(extra.errors[0].message,
    'redundant explicit wiki value: the header title already implies this Wikipedia page; use {wiki} instead')
})

// Code.
assert_lib_ast('code: inline sane',
  'a \\c[b c] d\n',
  [
    a('P', [
      t('a '),
      a('c', [t('b c')]),
      t(' d'),
    ]),
  ],
)
assert_lib_ast('code: inline shorthand simple',
  'a `b c` d\n',
  [
    a('P', [
      t('a '),
      a('c', [t('b c')]),
      t(' d'),
    ]),
  ]
)
// https://github.com/ourbigbook/ourbigbook/issues/171
assert_lib_ast('code: inline shorthand with only a backslash',
  'a `\\` d\n',
  [
    a('P', [
      t('a '),
      a('c', [t('\\')]),
      t(' d'),
    ]),
  ]
)
assert_lib_ast('code: inline shorthand escape backtick',
  'a \\`b c\n',
  [a('P', [t('a `b c')])]
)
assert_lib_ast('code: block literal sane',
  `a

\\C[[
b
c
]]

d
`,
  [
    a('P', [t('a')]),
    a('C', [t('b\nc')]),
    a('P', [t('d')]),
  ]
)
assert_lib_ast('code: block shorthand',
  `a

\`\`
b
c
\`\`

d
`,
  [
    a('P', [t('a')]),
    a('C', [t('b\nc')]),
    a('P', [t('d')]),
  ]
)
assert_lib_ast('code: with id has caption',
  `\`\`
aa
\`\`
{id=bb}
`,
  [
    a('C', [t('aa')], { id: [t('bb')] }, { id: 'bb'} ),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Code 1']",
    ]
  }
)
assert_lib_ast('code: with title has caption',
  `\`\`
aa
\`\`
{title=b b}
`,
  [
    a('C', [t('aa')], { title: [t('b b')] }, { id: 'code-b-b'} ),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Code 1. ']",
    ]
  }
)
assert_lib_ast('code: with description has caption',
  `\`\`
aa
\`\`
{description=b b}
`,
  [
    a('C', [t('aa')], { description: [t('b b')] }, { id: '-/1'} ),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Code 1. ']",
    ]
  }
)
assert_lib_ast('code: without id, title, nor description does not have caption',
  `\`\`
aa
\`\`
`,
  [
    a('C', [t('aa')], {}, { id: '-/1'} ),
  ],
  {
    assert_not_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Code 1']",
    ]
  }
)
assert_lib_ast('code: without id, title, nor description does not increment the code count',
  `\`\`
aa
\`\`
{id=00}

\`\`
bb
\`\`

\`\`
cc
\`\`
{id=22}
`,
  [
    a('C', [t('aa')], { id: [t('00')] }, { id: '00'} ),
    a('C', [t('bb')], {}, { id: '-/1'} ),
    a('C', [t('cc')], { id: [t('22')] }, { id: '22'} ),
  ],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Code 1']",
      "//x:span[@class='caption-prefix' and text()='Code 2']",
    ],
    assert_not_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Code 3']",
    ],
  },
)
// lint h-parent
assert_lib_stdin('header: parent works with ourbigbook.json lint h-parent equal parent and no includes',
  `= 1

= 2
{parent=1}
`,
  { convert_opts: { ourbigbook_json: { lint: { 'h-parent': 'parent', } } } }
)
assert_lib_error('header: number fails with ourbigbook.json lint h-parent = parent',
  `= 1

== 2
`,
  3, 1, undefined,
  { convert_opts: { ourbigbook_json: { lint: { 'h-parent': 'parent', } } } }
)
assert_lib_stdin('header: number works with ourbigbook.json lint h-parent = number',
  `= 1

== 2
`,
  { convert_opts: { ourbigbook_json: { lint: { 'h-parent': 'number', } } } }
)
assert_lib_error('header: parent fails with ourbigbook.json lint h-parent = number',
  `= 1

= 2
{parent=1}
`,
  3, 1, undefined,
  { convert_opts: { ourbigbook_json: { lint: { 'h-parent': 'number', } } } }
)
assert_lib_stdin('header: parent works with ourbigbook.json lint h-parent equal parent and includes with parent',
  `= 1

= 2
{parent=1}

\\Include[include-two-levels-parent]
`,
  {
    convert_opts: {
      ourbigbook_json: { lint: { 'h-parent': 'parent', } },
      embed_includes: true,
    }
  }
)
assert_lib_error('header: parent fails with ourbigbook.json lint h-parent equal parent and includes with number',
  `= 1

= 2
{parent=1}

\\Include[include-two-levels]
`,
  5, 1, 'include-two-levels.bigb',
  {
    convert_opts: {
      ourbigbook_json: { lint: { 'h-parent': 'parent', } },
      embed_includes: true,
    }
  }
)
assert_lib('header: descendant links imply tags', {
  convert_dir: true,
  convert_opts: { split_headers: true },
  filesystem: {
    'index.bigb': String.raw`= Toplevel

== Animal

== Direct <Animal>

\H[2][Nested \i[\b[<Animal>]]]

== Explicit \x[animal][link]

== Alternate title
{title2=An \i[<Animal>]}

== Body

<Animal>

\Image[image.jpg]{title=<Animal>}

== Topic <#Animal>
`,
    'image.jpg': '',
  },
  assert_xpath: {
    'direct-animal.html': ["//x:span[@class='tags']//x:a[@href='index.html#animal']"],
    'nested-animal.html': ["//x:span[@class='tags']//x:a[@href='index.html#animal']"],
    'animal.html': [
      `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='tagged']//x:a[@href='index.html#nested-animal']`,
    ],
  },
  postConvert: async ({ sequelize }) => {
    const { Ref } = sequelize.models
    assertRows(await Ref.findAll({
      where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] },
      order: [['to_id', 'ASC']],
    }), [
      { from_id: 'animal', to_id: 'alternate-title' },
      { from_id: 'animal', to_id: 'direct-animal' },
      { from_id: 'animal', to_id: 'explicit-link' },
      { from_id: 'animal', to_id: 'nested-animal' },
    ])
  },
})

assert_lib('header: implicit tags exclude the parent in the Animal example', {
  convert_dir: true,
  filesystem: { 'index.bigb': '= Animal\n\n== About \\i[<Animal>]\n' },
  postConvert: async ({ sequelize }) => {
    const { Ref } = sequelize.models
    assert.strictEqual(await Ref.count({ where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] } }), 0)
  },
})

assert_lib('header: implicit tags exclude distant ancestors but preserve explicit tags and siblings', {
  convert_dir: true,
  convert_opts: { split_headers: true },
  filesystem: { 'index.bigb': String.raw`= Home

== Animal

=== Branch

==== About \i[\b[<Animal>]]
{tag=Animal}
{title2=<Animal>}

==== More <Animals> and <Animal> and <Animal>

== Elsewhere \i[<Animal>]
` },
  assert_not_xpath: {
    'more-animals-and-animal-and-animal.html': ["//x:span[@class='tags']"],
  },
  postConvert: async ({ sequelize }) => {
    const { Ref } = sequelize.models
    assertRows(await Ref.findAll({
      where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] }, order: [['to_id', 'ASC']],
    }), [
      { from_id: 'animal', to_id: 'about-animal' },
      { from_id: 'animal', to_id: 'elsewhere-animal' },
    ])
  },
})

assert_lib('header: implicit tags resolve scoped names and parent arguments', {
  convert_dir: true,
  filesystem: { 'index.bigb': String.raw`= Home

== Animal
{scope}

=== Branch

==== About <Animal>

= Ancestor </Animal>
{parent=Branch}

=== Animal
` },
  postConvert: async ({ sequelize }) => {
    const { Ref } = sequelize.models
    assertRows(await Ref.findAll({ where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] } }), [
      { from_id: 'animal/animal', to_id: 'animal/about-animal' },
    ])
  },
})

assert_lib('header: implicit tags exclude ancestors across included files', {
  convert_dir: true,
  filesystem: {
    'index.bigb': '= Animal\n\n\\Include[branch]\n',
    'branch.bigb': '= Branch\n\n\\Include[leaf]\n',
    'leaf.bigb': '= About \\i[<Animal>]\n{title2=<Animal>}\n\n== Deeper <Animal>\n{tag=Animal}\n',
  },
  assert_not_xpath: { 'leaf.html': ["//x:div[@class='h top']//x:span[@class='tags']"] },
  postConvert: async ({ sequelize }) => {
    const { Ref } = sequelize.models
    const tags = await Ref.findAll({ where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] } })
    assert.strictEqual(tags.length, 1)
    assert.strictEqual(tags[0].to_id, 'deeper-animal')
    assert.strictEqual(tags[0].defined_at_line, 5)
  },
})

assert_lib('header: implicit tags are restored when cached include ancestry changes', {
  convert_dir: true,
  filesystem: {
    'index.bigb': '= Home\n\n== Animal\n\n\\Include[branch]\n',
    'branch.bigb': '= Branch\n\n\\Include[leaf]\n',
    'leaf.bigb': '= About \\i[<Animal>]\n',
  },
  postConvert: async ({ sequelize }) => {
    const { Ref } = sequelize.models
    const tags = { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] }
    assert.strictEqual(await Ref.count({ where: tags }), 0)
    for (const from_id of ['', 'animal']) {
      await Ref.update({ from_id }, {
        where: { type: Ref.Types[ourbigbook.REFS_TABLE_PARENT], to_id: 'branch' },
      })
      assert.deepStrictEqual(await ourbigbook_nodejs_webpack_safe.check_db(sequelize), [])
      assertRows(await Ref.findAll({ where: tags }), from_id === '' ? [
        { from_id: 'animal', to_id: 'leaf' },
      ] : [])
    }
  },
})

it('lib: check_db bounds reference loading by source file and keeps cross-file checks', async () => {
  const sequelize = await ourbigbook_nodejs_webpack_safe.createSequelize({
    storage: ourbigbook_nodejs_webpack_safe.SQLITE_MAGIC_MEMORY_NAME,
    logging: false,
  })
  try {
    const { File, Id, Ref } = sequelize.models
    const files = await File.bulkCreate(['a', 'b', 'c'].map(id => ({ path: `${id}.bigb` })))
    await Id.bulkCreate(['a', 'b', 'c', 'animal'].map((idid, i) => ({
      idid,
      defined_at: files[Math.min(i, 2)].id,
      macro_name: 'H',
      ast_json: JSON.stringify({ macro_name: 'H', args: {} }),
    })))
    const refs = []
    for (const [i, file] of files.entries()) {
      for (let line = 1; line <= 60; line++) {
        // Both candidates for a source location must be checked together, even
        // when their IDs live in a different file from the reference.
        for (const to_id of ['scope/animal', 'animal']) {
          refs.push({
            type: Ref.Types[ourbigbook.REFS_TABLE_X],
            from_id: ['a', 'b', 'c'][i], to_id,
            defined_at: file.id, defined_at_line: line, defined_at_col: 1,
            inflected: false,
          })
        }
      }
    }
    for (const file of files.slice(0, 2)) {
      refs.push({
        type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD], from_id: 'animal', to_id: 'a',
        defined_at: file.id, defined_at_line: 61, defined_at_col: 1, inflected: false,
      })
    }
    refs.push({
      type: Ref.Types[ourbigbook.REFS_TABLE_X], from_id: 'c', to_id: 'missing',
      defined_at: files[2].id, defined_at_line: 62, defined_at_col: 1, inflected: false,
    })
    await Ref.bulkCreate(refs)
    const findAll = Ref.findAll
    const loadedFiles = []
    Ref.findAll = async function(options) {
      // Fail if check_db ever goes back to loading all reference candidates.
      assert(files.some(file => file.id === options.where.defined_at))
      loadedFiles.push(options.where.defined_at)
      const rows = await findAll.call(this, options)
      assert(rows.length <= 121)
      return rows
    }
    await sequelize.transaction(async transaction => {
      assert.deepStrictEqual(await ourbigbook_nodejs_webpack_safe.check_db(sequelize, ['a.bigb'], {
        transaction, web: true,
      }), [])
      assert.deepStrictEqual(loadedFiles, [files[0].id])
      // A partial check must not resolve or delete other files' candidates.
      assert.strictEqual(await Ref.count({ where: { defined_at: files[1].id }, transaction }), 121)
      loadedFiles.length = 0
      assert.deepStrictEqual(await ourbigbook_nodejs_webpack_safe.check_db(sequelize, undefined, {
        transaction, web: true,
      }), [
        `b.bigb:61:1: ${ourbigbook.duplicateTagMessage('animal', 'a', 'a.bigb:61:1')}`,
        'c.bigb:62:1: internal link \\x to unknown id: "missing"',
      ])
      assert.deepStrictEqual(loadedFiles, files.map(file => file.id))
      assert.strictEqual(await Ref.count({ transaction }), 182)
      Ref.findAll = findAll
      await Ref.bulkCreate(files.slice(0, 2).map((file, i) => ({
        type: Ref.Types[ourbigbook.REFS_TABLE_PARENT], from_id: ['a', 'b'][i], to_id: 'c',
        defined_at: file.id, defined_at_line: 63, defined_at_col: 1, inflected: false,
      })), { transaction })
      // The duplicate-parent prefilter must still find the other parent even
      // when only one of the two defining files is being checked.
      assert.deepStrictEqual(await ourbigbook_nodejs_webpack_safe.check_db(sequelize, ['a.bigb'], {
        transaction, options: { ourbigbook_json: { lint: { filesAreIncluded: false } } },
      }), [
        'ID "c" has two parents: "a" defined at a.bigb:63:1 and "b" defined at b.bigb:63:1',
      ])
    })
  } finally {
    await sequelize.close()
  }
})

for (const failure of ['link', 'media', 'tag']) {
it(`lib: check_db retains successful files after ${failure} failure and stops immediately`, async () => {
  const sequelize = await ourbigbook_nodejs_webpack_safe.createSequelize({
    storage: ourbigbook_nodejs_webpack_safe.SQLITE_MAGIC_MEMORY_NAME, logging: false,
  })
  try {
    const { File, Id, Ref, ARef } = sequelize.models
    const files = await File.bulkCreate(['a', 'b', 'c'].map(id => ({ path: `${id}.bigb` })))
    const ids = await Id.bulkCreate(['a', 'b', 'c', 'target'].map((idid, i) => ({
      idid, defined_at: files[Math.min(i, 2)].id, macro_name: 'H',
      ast_json: JSON.stringify({ macro_name: 'H', args: {} }),
    })))
    const ref = (i, to_id, line=1, type=ourbigbook.REFS_TABLE_X) => ({
      type: Ref.Types[type], from_id: ['a', 'b', 'c'][i], to_id,
      defined_at: files[i].id, defined_at_line: line, defined_at_col: 1, inflected: false,
    })
    await Ref.bulkCreate([
      ref(0, 'target'), ref(0, 'scope/target'),
      ...(failure === 'link' ? [ref(1, 'missing')] : [ref(1, 'target'), ref(1, 'scope/target')]),
      ref(2, 'later-missing'),
      ...(failure === 'tag' ? [0, 1].map(i => ({
        ...ref(i, 'a', 2, ourbigbook.REFS_TABLE_X_CHILD), from_id: 'target',
      })) : []),
    ])
    if (failure === 'media') await ARef.create({
      from: ids[1].id, to: 'missing.png', defined_at: files[1].id, defined_at_line: 2, defined_at_col: 1,
    })
    const before = await Ref.findAll({ where: { defined_at: files[1].id }, raw: true })
    const visits = []
    let stats
    let missingMedia = true
    const opts = {
      stopOnError: true,
      options: { ourbigbook_json: { lint: { filesAreIncluded: false } } },
      filterFilesThatDontExist: refs => missingMedia ? refs : [],
      onCache: value => { stats = value },
      onFileStart: ({ file, cached }) => visits.push([file.path, cached]),
    }
    const check = () => ourbigbook_nodejs.checkDbWithCache(sequelize, undefined, opts)
    for (let run = 0; run < 2; run++) {
      visits.length = 0
      const errors = await check()
      assert.strictEqual(errors.length, 1)
      assert(errors[0].startsWith('b.bigb:'), errors.join('\n'))
      assert.deepStrictEqual(visits, [['a.bigb', run > 0], ['b.bigb', false]])
      assert.deepStrictEqual(stats, { checked: run ? 2 : 3, reused: run ? 1 : 0, structural: !run })
      // Successful normalization stays committed; failed normalization must not
      // erase missing-link candidates and turn the next run into a false success.
      assert.strictEqual(await Ref.count({ where: { defined_at: files[0].id, to_id: 'scope/target' } }), 0)
      assert.deepStrictEqual(await Ref.findAll({ where: { defined_at: files[1].id }, raw: true }), before)
      assert.strictEqual(await Ref.count({ where: { defined_at: files[2].id } }), 1)
    }
    if (failure === 'link') await Ref.destroy({ where: { defined_at: files[1].id } })
    if (failure === 'tag') await Ref.destroy({ where: { defined_at: files[1].id, type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] } })
    missingMedia = false
    visits.length = 0
    assert((await check())[0].startsWith('c.bigb:'))
    assert.deepStrictEqual(visits, [['a.bigb', true], ['b.bigb', false], ['c.bigb', false]])
    visits.length = 0
    assert((await check())[0].startsWith('c.bigb:'))
    assert.deepStrictEqual(visits, [['a.bigb', true], ['b.bigb', true], ['c.bigb', false]])
    // A structural edit still invalidates even the successful partial cache.
    await Id.create({ idid: 'new-target', defined_at: files[2].id, macro_name: 'H', ast_json: JSON.stringify({ macro_name: 'H', args: {} }) })
    visits.length = 0
    assert((await check())[0].startsWith('c.bigb:'))
    assert.deepStrictEqual(visits, [['a.bigb', false], ['b.bigb', false], ['c.bigb', false]])
    assert.strictEqual(stats.structural, true)
  } finally {
    await sequelize.close()
  }
})
}

for (const stopOnError of [false, true]) {
if (!ourbigbook_nodejs_front.postgres) assert_lib(`check_db cache invalidates changed files, structure and configuration, stopOnError=${stopOnError}`, {
  convert_dir: true,
  filesystem: {
    'index.bigb': '= Home\n\n\\Include[branch]\n\n== Animal\n',
    'branch.bigb': '= Branch\n\n\\Include[leaf]\n',
    'leaf.bigb': '= About <Animal>\n\n\\a[asset.txt]\n',
    'asset.txt': 'An asset',
  },
  postConvert: async ({ sequelize }) => {
    const { File, Id, Ref } = sequelize.models
    let stats
    let missingMedia = false
    const options = {
      stopOnError,
      filterFilesThatDontExist: refs => missingMedia ? refs : [],
      onCache: value => { stats = value },
    }
    const check = extra => ourbigbook_nodejs.checkDbWithCache(sequelize, undefined, { ...options, ...extra })
    const warm = async () => {
      assert.deepStrictEqual(await check(), [])
      assert.deepStrictEqual(stats, { checked: 0, reused: 3, structural: false })
    }
    assert.deepStrictEqual(await check(), [])
    assert.deepStrictEqual(stats, { checked: 3, reused: 0, structural: true })
    await warm()
    await File.update({ last_parse: new Date() }, { where: {} })
    await warm() // Rendering alone must not invalidate extraction checks.
    const leaf = await File.findOne({ where: { path: 'leaf.bigb' } })
    await sequelize.query('UPDATE "Id" SET ast_json = ast_json || \' \' WHERE defined_at = :id', { replacements: { id: leaf.id } })
    assert.deepStrictEqual(await check(), [])
    assert.deepStrictEqual(stats, { checked: 1, reused: 2, structural: false })
    await warm()
    const broken = await Ref.create({
      type: Ref.Types[ourbigbook.REFS_TABLE_X], from_id: 'leaf', to_id: 'missing',
      defined_at: leaf.id, defined_at_line: 5, defined_at_col: 1, inflected: false,
    })
    for (let i = 0; i < 2; i++) {
      assert.deepStrictEqual(await check(), ['leaf.bigb:5:1: internal link \\x to unknown id: "missing"'])
      assert.deepStrictEqual(stats, { checked: 1, reused: 2, structural: false })
    }
    await broken.destroy()
    assert.deepStrictEqual(await check(), [])
    missingMedia = true
    assert((await check())[0].includes('link to file that does not exist: "asset.txt"'))
    missingMedia = false
    await warm()
    // A changed file must also be compared against tags cached for other files.
    const tag = await Ref.findOne({ where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] } })
    const branch = await File.findOne({ where: { path: 'branch.bigb' } })
    const duplicate = await Ref.create({
      ...tag.toJSON(), id: undefined, defined_at: branch.id, defined_at_line: 8,
    })
    assert((await check()).some(error => error.includes('duplicate tag')))
    await duplicate.destroy()
    assert.deepStrictEqual(await check(), [])
    // Global checks must notice IDs added by another file, even if every old
    // reference still points at an existing target.
    const animal = await Id.findOne({ where: { idid: 'animal' } })
    const duplicateId = await Id.create({ ...animal.toJSON(), id: undefined, defined_at: branch.id })
    assert((await check()).some(error => error.includes('duplicated ID: "animal"')))
    assert.strictEqual(stats.structural, true)
    await duplicateId.destroy()
    assert.deepStrictEqual(await check(), [])
    // Reparenting changes whether a previously cached title link implies a tag.
    await Ref.update({ from_id: 'animal' }, { where: { type: Ref.Types[ourbigbook.REFS_TABLE_PARENT], to_id: 'branch' } })
    assert.deepStrictEqual(await check(), [])
    assert.strictEqual(stats.structural, true)
    assert.strictEqual(await Ref.count({ where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] } }), 0)
    await warm()
    assert.deepStrictEqual(await check({ force: true }), [])
    assert.strictEqual(stats.structural, true)
    await warm()
    // A missing trigger cannot leave behind a trusted cache after a DB rebuild.
    await sequelize.query('DROP TRIGGER "cli_check_Id_INSERT"')
    assert.deepStrictEqual(await check(), [])
    assert.strictEqual(stats.structural, true)
    await warm()
    // Checking only one file cannot hide unchecked changes from the next build.
    assert.deepStrictEqual(await ourbigbook_nodejs.checkDbWithCache(sequelize, ['leaf.bigb'], options), [])
    assert.deepStrictEqual(await check(), [])
    assert.strictEqual(stats.structural, true)
    assert.deepStrictEqual(await check({ options: { ourbigbook_json: { lint: { filesAreIncluded: false } } } }), [])
    assert.strictEqual(stats.structural, true)
    // Deleted files are invalidations even when all surviving revisions match.
    await File.destroy({ where: { id: leaf.id } })
    assert((await check()).some(error => error.includes('unknown id: "leaf"')))
    assert.strictEqual(stats.structural, true)
  },
})
}

if (!ourbigbook_nodejs_front.postgres) assert_cli('check_db logs files, stops early and resumes its cache across processes', {
  args: ['.', '--jobs', '1'],
  timeout: 15000,
  filesystem: {
    'index.bigb': '= Home\n\n\\Include[a]\n\n\\Include[b]\n\n\\Include[c]\n',
    'a.bigb': '= A\n',
    'b.bigb': '= B\n\n<Missing>\n',
    'c.bigb': '= C\n\n<Later missing>\n',
  },
  pre_exec: [{ cmd: ['ourbigbook', ['.', '--jobs', '1']], status: 1 }],
  assert_exit_status: 1,
  assert_stdout_contains: [
    /^check_db: a.bigb$/m,
    /^check_db: a.bigb \(cached; finished in \d+ ms\)$/m,
    /^check_db: b.bigb$/m,
    /^check_db: b.bigb \(failed; finished in \d+ ms\)$/m,
  ],
  assert_stdout_not_contains: [/^check_db: c.bigb/m, /^render:/m],
  assert_stderr_contains: ['b.bigb:3:2: internal link \\x to unknown id: "missing"'],
})

it('lib: header: duplicate tags are checked during extraction without a database', async () => {
  for (const title of ['<Animal>', '\\x[animal]', '\\i[\\b[<Animal>]]']) {
    const extra_returns = {}
    // The target need not have been defined or extracted yet.
    await ourbigbook.convert(`= Home\n\n== About ${title}\n{tag=Animal}\n`, {
      input_path: 'index.bigb',
      render: false,
    }, extra_returns)
    assert.strictEqual(extra_returns.errors.length, 1)
    const error = extra_returns.errors[0]
    assert.deepStrictEqual(error.source_location, new ourbigbook.SourceLocation(4, 1, 'index.bigb'))
    assert(error.message.startsWith('duplicate tag "animal" on header "about-animal", previous tag at index.bigb:3:'))
    assert(error.message.endsWith(
      'Links such as <...> in a header title automatically tag that header when the target is not an ancestor; consider removing the redundant {tag=...}.'
    ))
  }
})

it('lib: header: duplicate tag checking defers differing plural candidates to the database', async () => {
  const extra_returns = {}
  // <Animals> may resolve to a scoped singular "animal", while the explicit
  // tag resolves to "animals" elsewhere. Matching spellings alone aren't enough.
  await ourbigbook.convert('= Home\n\n== About <Animals>\n{tag=Animals}\n', {
    input_path: 'index.bigb',
    render: false,
  }, extra_returns)
  assert.deepStrictEqual(extra_returns.errors, [])
})

assert_lib('header: duplicate tags resolve nested cross-file links', {
  convert_dir: true,
  assert_check_db_errors: 1,
  filesystem: {
    'index.bigb': String.raw`= Toplevel

\Include[scope]

== Dog
`,
    'scope.bigb': String.raw`= Scope
{scope}

\Include[scope/dog]

== About \i[<Dogs>]
{tag=Dog}

== Both <Dog> and </Dog>
`,
    'scope/dog.bigb': '= Dog\n',
  },
  postConvert: async ({ sequelize }) => {
    const { Ref } = sequelize.models
    assertRows(await Ref.findAll({
      where: { type: Ref.Types[ourbigbook.REFS_TABLE_X_CHILD] },
      order: [['defined_at_line', 'ASC'], ['defined_at_col', 'ASC']],
    }), [
      { from_id: 'scope/dog', to_id: 'scope/about-dogs' },
      { from_id: 'scope/dog', to_id: 'scope/about-dogs' },
      { from_id: 'scope/dog', to_id: 'scope/both-dog-and-dog' },
      { from_id: 'dog', to_id: 'scope/both-dog-and-dog' },
    ])
    // Check duplicates without conversion options, as in the Web caller.
    const errors = await ourbigbook_nodejs_webpack_safe.check_db(sequelize)
    assert.deepStrictEqual(errors, [
      'scope.bigb:7:1: duplicate tag "scope/dog" on header "scope/about-dogs", previous tag at scope.bigb:6:14',
    ])
  },
})

assert_lib('header: duplicate tag checking retains database checks for reverse child relationships', {
  convert_dir: true,
  convert_opts: { ourbigbook_json: { enableArg: { H: { child: true } } } },
  assert_check_db_errors: 1,
  filesystem: {
    'index.bigb': '= Home\n\n== Animal\n{child=About}\n\n== About\n{tag=Animal}\n',
  },
  postConvert: async ({ sequelize }) => {
    assert.deepStrictEqual(await ourbigbook_nodejs_webpack_safe.check_db(sequelize), [
      'index.bigb:7:1: duplicate tag "animal" on header "about", previous tag at index.bigb:4:1',
    ])
  },
})

assert_cli('duplicate tag checking reports all duplicate locations before check_db', {
  args: ['--no-check-db', '.'],
  filesystem: {
    'index.bigb': String.raw`= Toplevel

== Animal

== About \i[<Animal>]
{tag=Animal}

== Another
{tag=Animal}
{tag=Animal}

== Repeated <Animal> and <Animal>
`,
    'ourbigbook.json': '{}',
  },
  assert_exit_status: 1,
  assert_stderr_contains: [
    'index.bigb:6:1: duplicate tag "animal" on header "about-animal", previous tag at index.bigb:5:14',
    'index.bigb:10:1: duplicate tag "animal" on header "another", previous tag at index.bigb:9:1',
    'index.bigb:12:27: duplicate tag "animal" on header "repeated-animal-and-animal", previous tag at index.bigb:12:14',
  ],
})

// lint h-tag
assert_lib_error('header: lint: h-tag child failure',
  `= 1
{tag=2}

== 2
`,
  2, 1, undefined,
  { convert_opts: { ourbigbook_json: { lint: { 'h-tag': 'child', } } } }
)
assert_lib_stdin('lint h-tag child pass',
  `= 1
{child=2}

== 2
`,
  { convert_opts: { ourbigbook_json: {
    lint: { 'h-tag': 'child' },
    enableArg: { 'H': { 'child': true } },
  } } }
)
assert_lib_error('lint h-tag tag failure',
  `= 1
{child=2}

== 2
`,
  2, 1, undefined,
  { convert_opts: { ourbigbook_json: { lint: { 'h-tag': 'tag', } } } }
)
assert_lib_stdin('header: lint: h-tag tag pass',
  `= 1
{tag=2}

== 2
`,
  { convert_opts: { ourbigbook_json: { lint: { 'h-tag': 'tag', } } } }
)
assert_lib_error('header: lint: has to be direct child of toplevel explicit',
  // While not stricly necessary for static convert, it leads to blowup only in web.
  // It also leads to hard to understand issues. Just prevent this insanity one and for all.
  //
  // We add the "asdf" to the quote otherwise there's a bug where it converts it down to:
  //
  // \Q[== h2]
  //
  // and it stops being a header.
  `= Toplevel

\\Q[
asdf

== h2
]
`,
  6, 1
)
assert_lib_error('header: lint: has to be direct child of toplevel implicit paragraph',
  `= Toplevel

== h2
asdf
`,
  3, 1
)
assert_lib_error('header: home article cannot have non-empty id',
  `= My home
{id=asdf}
`,
  2, 1, 'index.bigb',
  {
    input_path_noext: 'index',
  }
)
assert_lib_error('header: home article cannot have disambiguate',
  `= My home
{disambiguate=asdf}
`,
  2, 1, 'index.bigb',
  {
    input_path_noext: 'index',
  }
)
assert_lib_ast('header: home article can have empty id',
  // This is useful for web upload, where empty id allows identifying the article ID as being the index
  // without the need for out of band path which we kind of want to erradicate.
  `= My home
{id=}
`,
  undefined,
  {
    input_path_noext: 'index',
  }
)
assert_lib_error('header: invalid date argument fails gracefully',
  `= My home
{created=asdf}
`,
  2, 1, 'index.bigb',
  {
    input_path_noext: 'index',
  }
)

// Word counts.
assert_lib_ast('word count simple',
  `= h1

11 22 33
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//*[contains(@class, 'h-nav')]//*[@class='word-count' and text()='3']",
    ],
  }
)
assert_lib_ast('word count x',
  `= h1

I like \\x[my-h2]

== My h2
`,
  undefined,
  {
    assert_xpath_stdout: [
      // TODO the desired value is 4. 2 is not terrible though, better than 3 if we were considering the href.
      "//*[contains(@class, 'h-nav')]//*[@class='word-count' and text()='2']",
    ],
  }
)
assert_lib_ast('word count descendant in source',
  `= h1

11 22 33

== h2

44 55
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//*[contains(@class, 'h-nav')]//*[@class='word-count' and text()='3']",
      "//*[contains(@class, 'h-nav')]//*[@class='word-count-descendant' and text()='5']",
    ],
    assert_xpath: {
      'h2.html': [
        "//*[contains(@class, 'h-nav')]//*[@class='word-count' and text()='2']",
      ]
    },
    convert_opts: { split_headers: true },
  }
)
assert_lib('word count descendant from include without embed includes',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= h1

11 22 33

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

44 55
`
    },
    assert_xpath: {
      'index.html': [
        "//*[contains(@class, 'h-nav')]//*[contains(@class, 'word-count') and text()='3']",
        "//*[contains(@class, 'h-nav')]//*[contains(@class, 'word-count-descendant') and text()='5']",
      ]
    },
  }
)

// Toc
assert_lib_ast('xss: H id',
  `= tmp
{id=&\\<>"'}
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//x:div[contains(@class, \"h \") and @id=concat('&<>\"', \"'\")]",
    ]
  }
)

// Table of contents
assert_lib_ast('toc: split headers have correct table of contents',
  `= h1

== h1 1

== h1 2

=== h1 2 1

==== h1 2 1 1
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('h1')]}),
    a('H', undefined, {level: [t('2')], title: [t('h1 1')]}),
    a('H', undefined, {level: [t('2')], title: [t('h1 2')]}),
    a('H', undefined, {level: [t('3')], title: [t('h1 2 1')]}),
    a('H', undefined, {level: [t('4')], title: [t('h1 2 1 1')]}),
  ],
  {
    assert_xpath_stdout: [
    ],
    assert_xpath: {
      'notindex.html': [
        // There is a self-link to the Toc.
        "//*[@id='-/toc']",
        "//*[@id='-/toc']//x:a[@href='#-/toc' and text()=' Table of contents']",

        // ToC links have parent toc entry links.
        // Toplevel entries point to the ToC toplevel.
        `//*[@id='-/toc']//*[@id='-/toc/h1-1']//x:a[@href='#-/toc' and text()=' h1']`,
        `//*[@id='-/toc']//*[@id='-/toc/h1-2']//x:a[@href='#-/toc' and text()=' h1']`,
        // Inner entries point to their parent entries.
        `//*[@id='-/toc']//*[@id='-/toc/h1-2-1']//x:a[@href='#-/toc/h1-2' and text()=' h1 2']`,

        // The ToC numbers look OK.
        "//*[@id='-/toc']//x:a[@href='#h1-2' and text()='h1 2']",

        // The headers have ToC links.
        `${xpath_header(2, 'h1-1')}//x:a[@href='#-/toc/h1-1' and @class='toc']`,
        `${xpath_header(2, 'h1-2')}//x:a[@href='#-/toc/h1-2' and @class='toc']`,
        `${xpath_header(3, 'h1-2-1')}//x:a[@href='#-/toc/h1-2-1' and @class='toc']`,

        // Descendant count.
        "//*[@id='-/toc']//*[@class='title-div']//*[@class='descendant-count' and text()='4']",
        "//*[@id='-/toc']//*[@id='-/toc/h1-2']//*[@class='descendant-count' and text()='2']",
      ],
      'notindex-split.html': [
        // Split output files get their own ToCs.
        "//*[@id='-/toc']",
        "//*[@id='-/toc']//x:a[@href='#-/toc' and text()=' Table of contents']",
      ],
      'h1-2.html': [
        // Split output files get their own ToCs.
        "//*[@id='-/toc']",
        "//*[@id='-/toc']//x:a[@href='#-/toc' and text()=' Table of contents']",

        // The Toc entries of split output headers automatically cull out a level
        // of the full number tree. E.g this entry is `2.1` on the toplevel ToC,
        // but on this sub-ToC it is just `1.`.
        "//*[@id='-/toc']//x:a[@href='notindex.html#h1-2-1' and text()='h1 2 1']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#h1-2-1-1' and text()='h1 2 1 1']",

        // We have gone a bit back and forth on split vs nosplit here.
        // Related: https://github.com/ourbigbook/ourbigbook/issues/146
        `//*[@id='-/toc']//*[@id='-/toc/h1-2-1']//x:a[@href='#-/toc' and text()=' h1 2']`,
        `//*[@id='-/toc']//*[@id='-/toc/h1-2-1-1']//x:a[@href='#-/toc/h1-2-1' and text()=' h1 2 1']`,

        // Descendant count.
        "//*[@id='-/toc']//*[@class='title-div']//*[@class='descendant-count' and text()='2']",
        "//*[@id='-/toc']//*[@id='-/toc/h1-2-1']//*[@class='descendant-count' and text()='1']",
      ],
    },
    assert_not_xpath: {
      // A node without no children headers has no ToC,
      // as it would just be empty and waste space.
      'h1-2-1-1.html': ["//*[text()=' Table of contents']"],
    },
    convert_opts: { split_headers: true },
    input_path_noext: 'notindex',
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
    },
    convert_before_norender: ['index.bigb', 'notindex.bigb'],
  },
)
assert_lib('toc: toplevel scope is removed from table of content IDs',
  {
    convert_opts: { split_headers: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= h1
{scope}

== h1 1

== h1 2

=== h1 2 1

==== h1 2 1 1
`,
    },
    assert_xpath: {
      'notindex.html': [
        // There is a self-link to the Toc.
        "//*[@id='-/toc']",
        "//*[@id='-/toc']//x:a[@href='#-/toc' and text()=' Table of contents']",

        // ToC links have parent toc entry links.
        // Toplevel entries point to the ToC toplevel.
        `//*[@id='-/toc']//*[@id='-/toc/h1-1']//x:a[@href='#-/toc' and text()=' h1']`,
        `//*[@id='-/toc']//*[@id='-/toc/h1-2']//x:a[@href='#-/toc' and text()=' h1']`,
        // Inner entries point to their parent entries.
        `//*[@id='-/toc']//*[@id='-/toc/h1-2-1']//x:a[@href='#-/toc/h1-2' and text()=' h1 2']`,

        // The ToC numbers look OK.
        "//*[@id='-/toc']//x:a[@href='#h1-2' and text()='h1 2']",

        // The headers have ToC links.
        `${xpath_header(2, 'h1-1')}//x:a[@href='#-/toc/h1-1' and @class='toc']`,
        `${xpath_header(2, 'h1-2')}//x:a[@href='#-/toc/h1-2' and @class='toc']`,
        `${xpath_header(3, 'h1-2-1')}//x:a[@href='#-/toc/h1-2-1' and @class='toc']`,

        // Descendant count.
        "//*[@id='-/toc']//*[@class='title-div']//*[@class='descendant-count' and text()='4']",
        "//*[@id='-/toc']//*[@id='-/toc/h1-2']//*[@class='descendant-count' and text()='2']",
      ],
      'notindex-split.html': [
        // Split output files get their own ToCs.
        "//*[@id='-/toc']",
        "//*[@id='-/toc']//x:a[@href='#-/toc' and text()=' Table of contents']",
      ],
      'notindex/h1-2.html': [
        // Split output files get their own ToCs.
        "//*[@id='-/toc']",
        "//*[@id='-/toc']//x:a[@href='#-/toc' and text()=' Table of contents']",

        // The Toc entries of split output headers automatically cull out a level
        // of the full number tree. E.g this entry is `2.1` on the toplevel ToC,
        // but on this sub-ToC it is just `1.`.
        "//*[@id='-/toc']//x:a[@href='../notindex.html#h1-2-1' and text()='h1 2 1']",
        "//*[@id='-/toc']//x:a[@href='../notindex.html#h1-2-1-1' and text()='h1 2 1 1']",

        // We have gone a bit back and forth on split vs nosplit here.
        // Related: https://github.com/ourbigbook/ourbigbook/issues/146
        `//*[@id='-/toc']//*[@id='-/toc/h1-2-1']//x:a[@href='#-/toc' and text()=' h1 2']`,
        `//*[@id='-/toc']//*[@id='-/toc/h1-2-1-1']//x:a[@href='#-/toc/h1-2-1' and text()=' h1 2 1']`,

        // Descendant count.
        "//*[@id='-/toc']//*[@class='title-div']//*[@class='descendant-count' and text()='2']",
        "//*[@id='-/toc']//*[@id='-/toc/h1-2-1']//*[@class='descendant-count' and text()='1']",
      ],
    },
  },
)
assert_lib_error('toc: -/toc is a reserved id',
  `= h1

== toc
{id=-/toc}
`,
  3, 1);
it('lib: ID components are limited to 250 UTF-8 bytes', async () => {
  for (const id of ['a'.repeat(250), 'é'.repeat(125), 'scope/'.repeat(60) + 'a'.repeat(250)]) {
    assert.strictEqual(ourbigbook.getIdLengthError(id), undefined)
    const extra = {}
    await ourbigbook.convert(`\\i[text]{id=${id}}`, {}, extra)
    assert.deepStrictEqual(extra.errors, [])
  }
  for (const id of ['a'.repeat(251), '中'.repeat(84), 'scope/' + 'a'.repeat(251)]) {
    const error = ourbigbook.getIdLengthError(id)
    assert(error.includes('maximum 250'))
    for (const [source, options] of [
      [`= ${id}\n`, {}],
      [`= Short\n{id=${id}}\n`, {}],
      [`\\i[text]{id=${id}}`, {}],
      ['= Short\n', { input_path: id + '.bigb' }],
      [`= Short\n\n== ${id}\n{synonym}\n`, {}],
    ]) {
      for (const render of [false, true]) {
        const extra = {}
        await ourbigbook.convert(source, { ...options, render }, extra)
        assert(extra.errors.some(e => e.message.startsWith('ID path component is too long:')),
          JSON.stringify({ source, options, render, errors: extra.errors }))
      }
    }
  }
})
for (const outputFormat of ['html', 'bigb']) {
  assert_cli(`ID length: reject oversized split ${outputFormat} filenames cleanly`, {
    args: ['--split-headers', '--output-format', outputFormat, 'index.bigb'],
    filesystem: { 'index.bigb': `= Home\n\n== ${'a'.repeat(251)}\n` },
    assert_exit_status: 1,
    assert_stderr_contains: [
      'index.bigb:3:1: ID path component is too long: 251 UTF-8 bytes, maximum 250',
      /^(?![\s\S]*ENAMETOOLONG)[\s\S]*$/,
    ],
  })
}
assert_cli('ID length: accept a 250-byte split filename', {
  args: ['--split-headers', 'index.bigb'],
  filesystem: { 'index.bigb': `= Home\n\n== ${'a'.repeat(250)}\n` },
  assert_exists: [`_out/html/${'a'.repeat(250)}.html`],
})
assert_cli('ID length: reject oversized synonym filenames cleanly', {
  args: ['--split-headers', 'index.bigb'],
  filesystem: { 'index.bigb': `= Home\n\n== Short\n\n== ${'a'.repeat(251)}\n{synonym}\n` },
  assert_exit_status: 1,
  assert_stderr_contains: ['index.bigb:5:1: ID path component is too long'],
})
assert_cli('ID length: check generated split suffixes too', {
  args: ['--split-headers', `${'a'.repeat(250)}.bigb`],
  filesystem: { [`${'a'.repeat(250)}.bigb`]: '= Header\n' },
  assert_exit_status: 1,
  assert_stderr_contains: ['ID path component is too long: 256 UTF-8 bytes, maximum 250'],
})
assert_cli('ID length: parallel directory builds report source errors without crashing workers', {
  args: ['--jobs', '2', '--split-headers', '.'],
  filesystem: {
    'index.bigb': `= Home\n\n== ${'a'.repeat(251)}\n`,
    'other.bigb': '= Other\n',
  },
  assert_exit_status: 1,
  assert_stderr_contains: [
    'index.bigb:3:1: ID path component is too long',
    /^(?![\s\S]*(ENAMETOOLONG|worker exited unexpectedly))[\s\S]*$/,
  ],
})
for (const id of ['-', '-/child', 'parent/-', 'parent/-/child']) {
  assert_lib_error(`id: reserved route separator ${id}`, `= Header\n{id=${id}}\n`, 1, 1)
  assert_lib_error(`id: reserved route separator on inline macro ${id}`, `\\i[text]{id=${id}}`, 1, 1)
}
assert_lib_error('id: reserved route separator from input path', '= Header\n', 1, 1, 'parent/-/child.bigb', {
  input_path_noext: 'parent/-/child',
})
assert_lib_error('id: reserved route separator on file header', '= parent/-/file.txt\n{file}\n', 1, 1)
it('lib: file paths retain their namespace without a file argument', async () => {
  for (const ref_prefix of ['', '@user0']) {
    const prefix = ref_prefix ? ref_prefix + '/' : ''
    for (const [path, body, valid] of [
      ['-/file/c/mul_loop_asm_n.c', '', true],
      ['-/file/c/-/example.c', '', false],
      ['-/file/c/example.c', '\n== Other\n{id=-/file/other.c}\n', false],
      ['-/file/c/example.c', '\n\\i[Other]{id=-/file/other.c}\n', false],
      ['-/raw/c/example.c', '', false],
    ]) {
      const extra = {}
      await ourbigbook.convert('= c/example.c\n' + body, {
        input_path: prefix + path + '.bigb', path_sep: '/', ref_prefix, render: false,
      }, extra)
      if (valid) {
        assert.deepStrictEqual(extra.errors, [])
        assert.strictEqual(extra.context.header_tree.children[0].ast.id, prefix + path)
      } else {
        assert(extra.errors.some(error => error.message.includes('reserved for website routes')), path + body)
      }
    }
  }
})
for (const id of ['_out', '.git', '_out/child', '.git/child']) {
  assert_lib_error(`id: reserved toplevel filesystem name ${id}`, `= Header\n{id=${id}}\n`, 1, 1)
  assert_lib_error(`id: reserved toplevel filesystem name on inline macro ${id}`, `\\i[text]{id=${id}}`, 1, 1)
  assert_lib_error(`id: reserved filesystem name from input path ${id}`, '= Header\n', 1, 1, `${id}.bigb`, {
    input_path_noext: id,
  })
}
it('lib: reserved IDs allow underscore names and nested filesystem names', async () => {
  assert.strictEqual(ourbigbook.RESERVED_ID_SEPARATOR, '-')
  assert.deepStrictEqual([...ourbigbook.RESERVED_IDS].sort(), ['-', '.git', '_out', 'index'])
  for (const id of ['_toc', '_1', '_hello', '_out-other', '.git-other', 'parent/_out', 'parent/.git']) {
    const extraReturns = {}
    const html = await ourbigbook.convert(`\\i[text]{id=${id}}`, {}, extraReturns)
    assert.deepStrictEqual(extraReturns.errors, [], id)
    assert(html.includes(`id="${id}"`), id)
  }
  const extraReturns = {}
  const html = await ourbigbook.convert('= Header\n\n== User toc\n{id=_toc}\n\n\\x[_toc]', {}, extraReturns)
  assert.deepStrictEqual(extraReturns.errors, [])
  assert(html.includes('id="-/toc"'))
  assert(html.includes('id="_toc"'))
})
assert_lib_error('id: reserved index', '= Index\n', 1, 1)
assert_lib_error('id: reserved scoped index', '= Parent\n{scope}\n\n== Index\n', 4, 1)
assert_lib('toc: table of contents contains included headers numbered without embed includes',
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\Q[\\x[notindex2]{full}]

\\Include[notindex2]

== Notindex h2
`,
      'notindex2.bigb': `= Notindex2

== Notindex2 h2

== Notindex2 h3

\\Include[notindex3]
`,
      'notindex3.bigb': `= Notindex3

== Notindex3 h2

== Notindex3 h3
`,
      'ourbigbook.json': '{ "h": { "numbered": true } }',
    },
    assert_xpath: {
      'notindex.html': [
        "//x:blockquote//x:a[@href='notindex2.html' and text()='Section 1. \"Notindex2\"']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html' and @data-test='0' and text()='Notindex2']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2' and @data-test='1' and text()='Notindex2 h2']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2']//x:i[@class='n' and text()='1.1. ']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h3' and @data-test='2' and text()='Notindex2 h3']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h3']//x:i[@class='n' and text()='1.2. ']",
        "//*[@id='-/toc']//x:a[@href='notindex3.html' and @data-test='3' and text()='Notindex3']",
        "//*[@id='-/toc']//x:a[@href='notindex3.html']//x:i[@class='n' and text()='1.2.1. ']",
        "//*[@id='-/toc']//x:a[@href='notindex3.html#notindex3-h2' and @data-test='4' and text()='Notindex3 h2']",
        "//*[@id='-/toc']//x:a[@href='notindex3.html#notindex3-h2']//x:i[@class='n' and text()='1.2.1.1. ']",
        "//*[@id='-/toc']//x:a[@href='notindex3.html#notindex3-h3' and @data-test='5' and text()='Notindex3 h3']",
        "//*[@id='-/toc']//x:a[@href='notindex3.html#notindex3-h3']//x:i[@class='n' and text()='1.2.1.2. ']",
        "//*[@id='-/toc']//x:a[@href='#notindex-h2' and @data-test='6' and text()='Notindex h2']",
        "//*[@id='-/toc']//x:a[@href='#notindex-h2']//x:i[@class='n' and text()='2. ']",
      ],
      'notindex-split.html': [
        // Links to external source files keep the default split just like regular links.
        "//*[@id='-/toc']//x:a[@href='notindex2.html' and text()='Notindex2']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2' and text()='Notindex2 h2']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2']//x:i[@class='n' and text()='1.1. ']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#notindex-h2' and text()='Notindex h2']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#notindex-h2']//x:i[@class='n' and text()='2. ']",
      ],
    },
  },
)
for (const splitDefault of [false, true]) {
  for (const tocMaxEntries of [0, 3]) {
    assert_lib(`toc: subheader containing an include splitDefault=${splitDefault} tocMaxEntries=${tocMaxEntries}`, {
      convert_dir: true,
      convert_opts: {
        split_headers: true,
        ourbigbook_json: { h: { splitDefault }, tocMaxEntries },
      },
      filesystem: {
        'index.bigb': '= Home\n\n\\Include[university]\n',
        'university.bigb': `= University

= Courses
{parent=University}

= Mathematics course
{parent=Courses}

= Mathematical Tripos
{synonym}{title2}

\\Include[exams]
`,
        'exams.bigb': '= Exams\n\n== Paper\n\nExam content.\n',
      },
      assert_xpath: {
        'index.html': [
          `//*[@id='-/toc']//x:a[@data-test and @href='${splitDefault ? 'mathematics-course.html' : 'university.html#mathematics-course'}' and text()='Mathematics course']`,
        ],
        'mathematics-course.html': [
          // An included header still links to its own page, independently of
          // the split preference of the ordinary header that contains it.
          "//*[@id='-/toc']//x:a[@data-test and @href='exams.html' and text()='Exams']",
        ],
        'paper.html': [
          "//x:div[@class='p' and text()='Exam content.']",
        ],
      },
      assert_not_xpath: tocMaxEntries ? {
        'index.html': [`//*[@id='${ourbigbook.tocId('exams')}']`],
      } : {},
    })
  }
}
assert_lib('toc: table of contents respects numbered=0 of included headers',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\Include[notindex2]

== Notindex h2
`,
      'notindex2.bigb': `= Notindex2
{numbered=0}

== Notindex2 h2
`,
      'ourbigbook.json': '{ "h": { "numbered": true } }',
    },
    assert_xpath: {
      'notindex.html': [
        "//*[@id='-/toc']//x:a[@href='notindex2.html' and text()='Notindex2']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2' and text()='Notindex2 h2']",
        "//*[@id='-/toc']//x:a[@href='#notindex-h2' and text()='Notindex h2']",
        "//*[@id='-/toc']//x:a[@href='#notindex-h2']//x:i[@class='n' and text()='2. ']",
      ],
    },
    assert_not_xpath: {
      'notindex.html': [
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2']//x:i[@class='n']",
      ],
    },
  },
)
const tocLimitSource = `= Home

== A

=== Aa

==== Aaa

===== Aaaa

=== Ab

== B

=== Ba

==== Baa

== C
`
for (const [limit, depth, count] of [
  [undefined, 4, 9], [0, 4, 9], [10, 4, 9], [9, 4, 9],
  [8, 3, 8], [7, 2, 6], [6, 2, 6], [5, 1, 3], [3, 1, 3], [2, 1, 3], [1, 1, 3],
]) {
  it(`lib: toc: tocMaxEntries=${limit} keeps complete depth levels`, async () => {
    const extra = {}
    const html = await ourbigbook.convert(tocLimitSource, {
      add_test_instrumentation: true,
      ourbigbook_json: { tocMaxEntries: limit },
    }, extra)
    assert.deepStrictEqual(extra.errors, [])
    assert_xpath("//*[@id='-/toc']//x:a[@data-test]", html, { count })
    assert_xpath('//x:div[@class="toc-limited"]', html, { count: count < 9 ? 1 : 0 })
    if (count < 9) {
      assert_xpath(`//*[@id='-/toc']/following-sibling::*[1][self::x:div and @class='toc-limited']`, html)
      assert_xpath('//x:div[@class="toc-limited"]/x:span[@title="Help" and @class="icon fa-solid-900" and text()="\u{f05a}"]', html)
      assert(html.includes(`This table of contents was limited to ${depth} ${depth === 1 ? 'level' : 'levels'} because the full table had more than ${limit} entries. There are 9 articles in total. Navigate to descendant articles to view more entries.`))
    }
    assert_xpath("//*[@id='-/toc']//x:li[contains(@class, 'has-child') and not(x:ul)]", html, { count: 0 })
    for (const [id, level] of [['a', 1], ['aa', 2], ['aaa', 3], ['aaaa', 4], ['ab', 2], ['b', 1], ['ba', 2], ['baa', 3], ['c', 1]]) {
      const visible = level <= depth
      assert_xpath(`//*[@id='${ourbigbook.tocId(id)}']`, html, { count: visible ? 1 : 0 })
      // Culling only affects the outline; every section remains in the page,
      // and its TOC shortcut points to an existing anchor.
      assert_xpath(`//x:div[@id='${id}']`, html)
      assert_xpath(`//x:div[@id='${id}']//x:nav//x:a[@class='toc' and @href='#${visible ? ourbigbook.tocId(id) : ourbigbook.Macro.TOC_ID}']`, html)
    }
  })
}

it('lib: toc: tocMaxEntries does not limit Web rendering', async () => {
  const extra = {}
  const html = await ourbigbook.convert(tocLimitSource, {
    add_test_instrumentation: true, webMode: true,
    ourbigbook_json: { tocMaxEntries: 1 },
  }, extra)
  assert.deepStrictEqual(extra.errors, [])
  assert_xpath("//*[@id='-/toc']//x:a[@data-test]", html, { count: 9 })
  assert_xpath('//x:div[@class="toc-limited"]', html, { count: 0 })
})

it('lib: toc: tocMaxEntries preserves multiple toplevel headers even over budget', async () => {
  const extra = {}
  const html = await ourbigbook.convert('= One\n\n== Child\n\n= Two\n', {
    add_test_instrumentation: true, ourbigbook_json: { tocMaxEntries: 1 },
  }, extra)
  assert.deepStrictEqual(extra.errors, [])
  assert_xpath("//*[@id='-/toc']//x:a[@data-test]", html, { count: 2 })
  for (const id of ['one', 'two']) assert_xpath(`//*[@id='${ourbigbook.tocId(id)}']`, html)
  assert_xpath(`//*[@id='${ourbigbook.tocId('child')}']`, html, { count: 0 })
})

it('lib: toc: tocMaxEntries rejects invalid configuration', () => {
  for (const tocMaxEntries of [-1, 1.5, '3', null, true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => ourbigbook.convertInitOptions({ ourbigbook_json: { tocMaxEntries } }),
      /tocMaxEntries must be a non-negative integer/)
  }
})

assert_lib('toc: tocMaxEntries applies independently to split pages and includes', {
  convert_dir: true,
  convert_opts: { split_headers: true },
  filesystem: {
    'ourbigbook.json': '{ "tocMaxEntries": 2 }',
    'index.bigb': '= Home\n\n\\Include[branch]\n\n== Other\n',
    'branch.bigb': '= Branch\n\n== Child one\n\n=== Deep\n\n== Child two\n',
  },
  assert_xpath: {
    'index.html': [
      "//*[@id='-/toc'][count(.//x:a[@data-test])=2]",
      "//*[@id='-/toc']//x:a[@data-test and @href='branch.html']",
      "//*[@id='-/toc']//x:a[@data-test and @href='#other']",
      "//x:div[@class='toc-limited' and contains(., 'There are 5 articles in total.') ]",
    ],
    'branch.html': [
      "//*[@id='-/toc'][count(.//x:a[@data-test])=2]",
      "//*[@id='-/toc']//x:a[@data-test and @href='#child-one']",
      "//*[@id='-/toc']//x:a[@data-test and @href='#child-two']",
      "//x:div[@id='deep']//x:nav//x:a[@class='toc' and @href='#-/toc']",
      "//x:div[@class='toc-limited' and contains(., 'There are 3 articles in total.') ]",
    ],
    'child-one.html': [
      "//*[@id='-/toc'][count(.//x:a[@data-test])=1]",
      `//*[@id='${ourbigbook.tocId('deep')}']`,
      "//x:body[not(.//x:div[@class='toc-limited'])]",
    ],
  },
})

assert_cli('toc: tocMaxEntries is passed to parallel static workers', {
  args: ['-j', '2', '.'],
  filesystem: {
    'ourbigbook.json': '{ "tocMaxEntries": 1 }',
    'index.bigb': '= Home\n\n\\Include[branch]\n',
    'branch.bigb': '= Branch\n\n== Child one\n\n== Child two\n\n=== Deep\n',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/index.html`]: ["//*[@id='-/toc'][count(.//x:a[@data-test])=1]"],
    [`${TMP_DIRNAME}/html/branch.html`]: ["//*[@id='-/toc'][count(.//x:a[@data-test])=2]"],
  },
})

const compactTocFilesystem = {
  'ourbigbook.json': JSON.stringify({ tocMaxEntries: 3, h: { numbered: true } }),
  'index.bigb': '= Home\n\n<hidden leaf 99>{full}\n\n\\Include[branch]\n\n== Other\n\n\\Include[second]\n',
  'branch.bigb': '= Branch\n{numbered=0}\n\nBranch words here.\n\n== Middle\n{numbered}\n\nMiddle words.\n\n' +
    Array.from({ length: 150 }, (_, i) => `=== Hidden leaf ${i}\n\nLeaf words ${i}.\n`).join('\n'),
  'second.bigb': '= Second\n\n== Second <hidden leaf 98>{full}\n{id=second-child}\n\n=== Second deep\n\nSecond body words.\n',
}
assert_lib('toc: compact descendant loading preserves rendered pages and referenced hidden nodes', {
  convert_dir: true,
  convert_opts: { split_headers: true },
  filesystem: compactTocFilesystem,
  postConvert: async ({ sequelize, convertOpts }) => {
    for (const output_format of [ourbigbook.OUTPUT_FORMAT_HTML, ourbigbook.OUTPUT_FORMAT_GITHUB_MARKDOWN]) {
      const results = []
      const parsedIds = []
      for (const compact of [false, true]) {
        const provider = new ourbigbook_nodejs_webpack_safe.SqlDbProvider(sequelize)
        const parsed = new Set()
        const parse = provider.row_to_ast.bind(provider)
        provider.row_to_ast = (row, context) => { parsed.add(row.idid); return parse(row, context) }
        if (!compact) {
          const fetch = provider.fetch_header_tree_ids.bind(provider)
          provider.fetch_header_tree_ids = (ids, opts) => fetch(ids, { ...opts, compact: false })
        }
        const extra = {}
        await ourbigbook.convert(compactTocFilesystem['index.bigb'], {
          ...convertOpts, output_format, input_path: 'index.bigb', db_provider: provider,
        }, extra)
        assert.deepStrictEqual(extra.errors, [])
        results.push(Object.fromEntries(Object.entries(extra.rendered_outputs).map(([name, row]) => [name, row.full])))
        parsedIds.push(parsed)
      }
      assert.deepStrictEqual(results[1], results[0], output_format)
      assert(parsedIds[0].size > 150)
      assert(parsedIds[1].size < 20, [...parsedIds[1]].join(', '))
      assert(parsedIds[1].has('hidden-leaf-99'))
      assert(!parsedIds[1].has('hidden-leaf-100'))
    }
  },
})

if (false) {
// Not implemented yet.
assert_lib('toc: json: table of contents respects tocMaxCrossSource',
  {
    convert_dir: true,
    filesystem: {
      'notindex.bigb': `= Notindex h1

== Notindex h2

\\Include[notindex2]

=== Notindex h3

`,
      'notindex2.bigb': `= Notindex2
{numbered=0}

== Notindex2 h2

=== Notindex2 h3

==== Notindex2 h4

===== Notindex2 h5
`,
    },
    assert_xpath: {
      'notindex.html': [
        "//*[@id='-/toc']//x:a[@href='#notindex-h2' and text()='1. Notindex h2']",
        //"//*[@id='-/toc']//x:a[@href='#notindex-h2' and text()='2. Notindex h2']",
        //"//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2' and text()='Notindex2 h2']",
        //"//*[@id='-/toc']//x:a[@href='notindex2.html' and text()='1.1. Notindex h3']",
      ],//
    },
  },
)
}
assert_lib('toc: table of contents include placeholder header has no number when under numbered=0',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
{numbered=0}

\\Q[\\x[notindex2]{full}]

\\Include[notindex2]

== Notindex h2
`,
      'notindex2.bigb': `= Notindex2

== Notindex2 h2
`,
      'ourbigbook.json': '{ "h": { "numbered": true } }',
    },
    assert_xpath: {
      'notindex.html': [
        "//x:blockquote//x:a[@href='notindex2.html' and text()='Section \"Notindex2\"']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html' and text()='Notindex2']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2' and text()='Notindex2 h2']",
        "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2']//x:i[@class='n' and text()='1. ']",
        "//*[@id='-/toc']//x:a[@href='#notindex-h2' and text()='Notindex h2']",
      ],
    },
    assert_not_xpath: {
      'notindex.html': [
        "//*[@id='-/toc']//x:a[@href='notindex2.html']//x:i[@class='n']",
        "//*[@id='-/toc']//x:a[@href='#notindex2-h2']//x:i[@class='n']",
      ],
    },
  },
)
assert_lib('toc: table of contents does not show synonyms of included headers',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\Include[notindex2]
`,
      'notindex2.bigb': `= Notindex2

== Notindex2 h2

= Notindex2 h2 synonym
{synonym}

== Notindex2 h2 2
`,
    },
    //assert_xpath: {
    //  'notindex.html': [
    //    "//*[@id='-/toc']//x:a[@href='notindex2.html' and text()='1. Notindex2']",
    //    "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2' and text()='1.1. Notindex2 h2']",
    //    "//*[@id='-/toc']//x:a[@href='notindex2.html#notindex2-h2-2' and text()='1.2. Notindex2 h2 2']",
    //  ],
    //},
    //assert_not_xpath: {
    //  'notindex.html': [
    //    "//*[@id='-/toc']//x:a[contains(text(),'synonym')]",
    //  ],
    //},
  },
)
assert_lib('toc: header numbered=0 in ourbigbook.json works across source files and on table of contents',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
      ourbigbook_json: { h: { numbered: false } }
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== H2
`,
      'notindex.bigb': `= Notindex

== Notindex h2
`,
    },
    assert_xpath: {
      'index.html': [
        "//*[@id='-/toc']//x:a[@href='notindex.html' and text()='Notindex']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#notindex-h2' and text()='Notindex h2']",
        "//*[@id='-/toc']//x:a[@href='#h2' and text()='H2']",
      ],
      'notindex.html': [
        "//*[@id='-/toc']//x:a[@href='#notindex-h2' and text()='Notindex h2']",
      ],
    },
  },
)
assert_lib('toc: split header with an include and no headers has a single table of contents',
  // At 074bacbdd3dc9d3fa8dafec74200043f42779bec was getting two.
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
      ourbigbook_json: { h: { numbered: false } }
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
    },
    assert_xpath: {
      'split.html': [
        "//*[@id='-/toc']",
      ],
    },
  },
)
assert_lib('toc: toplevel scope gets removed on table of contents of included headers',
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

\\Q[\\x[notindex/notindex-h2]{full}]

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
{scope}

== Notindex h2
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:blockquote//x:a[@href='notindex.html#notindex-h2' and text()='Section \"Notindex h2\"']",
        "//*[@id='-/toc']//x:a[@href='notindex.html' and text()='Notindex']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#notindex-h2' and text()='Notindex h2']",
      ],
      'split.html': [
        "//*[@id='-/toc']//x:a[@href='notindex.html' and text()='Notindex']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#notindex-h2' and text()='Notindex h2']",
      ],
    },
  },
)
assert_lib('toc: disambiguate shows on toc but title2 does not',
  // Previously we were showing title2. But it can get a bit dirty. So we have opted
  // to go for the philosophy of "only show on ToC if it matters for the ID" for now.
  {
    convert_dir: true,
    convert_opts: { split_headers: true },
    filesystem: {
      'index.bigb': `= Toplevel

== Asdf
{disambiguate=zxcv}
{title2=qwer}
`,
    },
    assert_xpath: {
      'index.html': [
        "//*[@id='-/toc']//x:a[@href='#asdf-zxcv' and text()='Asdf (zxcv)']",
      ],
    },
  },
)
assert_lib('toc: title with x does not create nested links',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

== Target

== <Target> tribute
`,
    },
    assert_xpath: {
      'index.html': [
        "//*[@id='-/toc']//x:a[@href='#target-tribute' and contains(., 'Target tribute')]",
      ],
    },
    assert_not_xpath: {
      'index.html': [
        "//*[@id='-/toc']//x:a[@href='#target-tribute']//x:a",
      ],
    },
  },
)

assert_lib_ast('toc: the toc is added before the first h1 when there are multiple toplevel h1',
  `aa

= h1

= h2
`,
  [
    a('P', [t('aa')]),
    a('H', undefined, {level: [t('1')], title: [t('h1')]}),
    a('H', undefined, {level: [t('1')], title: [t('h2')]}),
  ],
  {
    assert_xpath_stdout: [
      "//x:div[@class='p' and text()='aa']",
      "//*[@id='-/toc']",
      xpath_header(1, 'h1', undefined, { hasToc: true }),
      xpath_header(1, 'h2', undefined, { hasToc: false }),
    ],
  }
)
assert_lib_ast('toc: the toc is added before the first h2 when there is a single h1 and a single h2',
  `= h1

== h2
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//*[@id='-/toc']",
      xpath_header(1, 'h1', undefined, { hasToc: false }),
      xpath_header(2, 'h2', undefined, { hasToc: true }),
    ],
  }
)
assert_lib_ast('toc: the toc is added before the first h2 when there is a single h1 and a two h2',
  `= h1

== h2

== h2 2
`,
  undefined,
  {
    assert_xpath_stdout: [
      "//*[@id='-/toc']",
      xpath_header(1, 'h1', undefined, { hasToc: false }),
      xpath_header(2, 'h2', undefined, { hasToc: true }),
      xpath_header(2, 'h2-2', undefined, { hasToc: false }),
    ],
  }
)
assert_lib('toc: ancestors list shows after toc on toplevel',
  {
    filesystem: {
      'index.bigb': `= Asdf

== h2

=== h3
`,
    },
    convert_dir: true,
    convert_opts: { split_headers: true },
    assert_xpath: {
      'h2.html': [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html']`,
      ],
      'h3.html': [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html']`,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html#h2']`,
      ],
      //'h4.html': [
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html']`,
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html#h2']`,
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html#h3']`,
      //],
      //'notindex.html': [
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html']`,
      //],
      //'notindex2.html': [
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html']`,
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex.html']`,
      //],
      //'notindex3.html': [
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html']`,
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex.html']`,
      //  `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex2.html']`,
      //],
    },
    assert_not_xpath: {
      'index.html': [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']`,
      ],
    },
  }
)

// Math.
// \M
// Minimal testing since this is mostly factored out with code tests.
assert_lib_ast('math: inline sane',
  '\\m[[\\sqrt{1 + 1}]]\n',
  [a('P', [a('m', [t('\\sqrt{1 + 1}')])])],
)
assert_lib_ast('math: inline shorthand simple',
  '$\\sqrt{1 + 1}$\n',
  [a('P', [a('m', [t('\\sqrt{1 + 1}')])])],
)
assert_lib_ast('math: inline escape dollar',
  'a \\$b c\n',
  [a('P', [t('a $b c')])],
)
assert_lib_ast('math: block sane',
  '\\M[[\\sqrt{1 + 1}]]',
  [a('M', [t('\\sqrt{1 + 1}')])],
)
assert_lib_ast('math: block shorthand',
  '$$\\sqrt{1 + 1}$$',
  [a('M', [t('\\sqrt{1 + 1}')])],
)
assert_lib_stdin('math: define and use in another block with split headers',
  // Can lead to double redefinition errors if we are not careful on implementation.
  `$$
  \\newcommand{\\mycmd}[0]{hello}
  $$

$$
\\mycmd
$$
`,
  {
    convert_opts: { split_headers: true },
  }
)
assert_lib_stdin('math: block with comment on last line',
  // KaTeX parse error: LaTeX-incompatible input and strict mode is set to 'error': % comment has no terminating newline; LaTeX would fail because of commenting the end of math mode (e.g. $) [commentAtEnd]
  `$$
% my comment
$$
`,
)
assert_lib_error('math: undefined macro', '\\m[[\\reserved_undefined]]', 1, 3);
assert_lib_ast('math: with description has caption',
  `$$
aa
$$
{description=b b}
`,
  [a('M', [t('aa')], { description: [t('b b')] }, { id: '-/1'})],
  {
    assert_xpath_stdout: [
      "//x:span[@class='caption-prefix' and text()='Equation 1. ']",
    ]
  }
)

// Quote.
// \Q
assert_lib_ast('quotation: sane quote without inner paragraph',
  '\\Q[aa]\n',
  [a('Q', [t('aa')])],
)
assert_lib_ast('quotation: generates valid HTML with title sane',
  `\\Q[My quote]{title=My title}
`,
  [a('Q', [t('My quote')], { title: [t('My title')] }, { id: 'quote-my-title'})],
  {
    assert_xpath_stdout: [
      `//x:div[@id='quote-my-title']//x:blockquote[text()='My quote']`,
    ],
  }
)
assert_lib_ast('quotation: generates valid HTML with title shorthand',
  `> My quote
{title=My title}
`,
  [a('Q', [t('My quote')], { title: [t('My title')] }, { id: 'quote-my-title'})],
  {
    assert_xpath_stdout: [
      `//x:div[@id='quote-my-title']//x:blockquote[text()='My quote']`,
    ],
  }
)
assert_lib_ast('quotation: shorthand simple',
  `Before quote

> My quote

After quote
`,
  [
    a('P', [t('Before quote')]),
    a('Q', [t('My quote')]),
    a('P', [t('After quote')]),
  ],
)
assert_lib_ast('quotation: shorthand with paragraph',
  `Before quote

> My quote

  Another paragraph

After quote
`,
  [
    a('P', [t('Before quote')]),
    a('Q', [
      a('P', [t('My quote')]),
      a('P', [t('Another paragraph')]),
    ]),
    a('P', [t('After quote')]),
  ],
)
assert_lib_ast('quotation: backslash escape works',
  `Before quote

\\> My quote

After quote
`,
  [
    a('P', [t('Before quote')]),
    a('P', [t('> My quote')]),
    a('P', [t('After quote')]),
  ],
)

// Include.
const include_opts = {
  convert_opts: {
    embed_includes: true,
  }
};
const include_two_levels_ast_args = [
  a('H', undefined, {level: [t('2')], title: [t('ee')]}),
  a('P', [t('ff')]),
  a('H', undefined, {level: [t('3')], title: [t('gg')]}),
  a('P', [t('hh')]),
]

// \Include
assert_lib_ast('include: simple with paragraph with embed includes',
  `= Toplevel

Toplevel paragraph.

\\Include[include-one-level-1]

\\Include[include-one-level-2]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('Toplevel')]}),
    a('P', [t('Toplevel paragraph.')]),
    a('H', undefined, {level: [t('2')], title: [t('Include one level 1')]}),
    a('P', [t('Include one level 1 paragraph.')]),
    a('H', undefined, {level: [t('2')], title: [t('Include one level 2')]}),
    a('P', [t('Include one level 2 paragraph.')]),
  ],
  {
    convert_opts: {
      embed_includes: true,
    },
    filesystem: default_filesystem2,
    assert_xpath_stdout: [
        "//x:div[@class='p' and text()='Include one level 1 paragraph.']",
    ],
  },
)
assert_lib('include: with unscoped parent after scope does not force pick the scope',
  // https://github.com/ourbigbook/ourbigbook/issues/232#issuecomment-2402776284
  {
    filesystem: {
      'index.bigb': `= Toplevel

== No scope

=== My scope
{scope}

==== In my scope 1

\\Include[notindex]{parent=No scope}
`,
      'notindex.bigb': `= Notindex
`,
    },
    convert_dir: true,
  },
)
assert_lib_error('include: cannot be added in the middle of headers',
  // https://github.com/ourbigbook/ourbigbook/issues/344
  `= Toplevel

asdf

\\Include[notindex]

qwer

== h2
`,
  5, 1, 'index.bigb',
  {
    filesystem: {
      'notindex.bigb': `= Notindex
`,
    },
    input_path_noext: 'index',
    // TODO https://github.com/ourbigbook/ourbigbook/issues/342
    convert_opts: { ourbigbook_json: { lint: { filesAreIncluded: false } } },
    convert_before_norender: ['notindex.bigb'],
  },
)
assert_lib_ast('include: parent argument with embed includes',
  `= h1

== h2

\\Include[include-one-level-1]{parent=h1}
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('h1')]}),
    a('H', undefined, {level: [t('2')], title: [t('h2')]}),
    // This is level 2, not three, since it's parent is h1.
    a('H', undefined, {level: [t('2')], title: [t('cc')]}),
    a('P', [t('dd')]),
  ],
  include_opts,
  //{
  //  convert_opts: {
  //    embed_includes: true,
  //  }
  //},
)
assert_lib('include: parent argument works for toplevel',
  // https://github.com/ourbigbook/ourbigbook/issues/231
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]{parent=}
`,
      'notindex.bigb': `= Notindex
`,
    },
    convert_dir: true,
  }
)
assert_lib_error('include: parent argument to old ID fails gracefully with levels',
  // Related to https://github.com/ourbigbook/ourbigbook/issues/341
  `= h1

== h2

== h2 2

\\Include[include-one-level-1]{parent=h2}
`,
  7, 30, undefined, include_opts,
)
// TODO test not quite correct, have to remember how to do a error check with multiple files.
assert_lib_error('include: parent argument to old ID fails gracefully with parent',
  // Related to https://github.com/ourbigbook/ourbigbook/issues/341
  `= h1

= h2
{parent=}

= h2 2
{parent=}

\\Include[include-one-level-1]{parent=h2}
`,
  9,
  // Points to the `{` in `{parent=h2}`.
  30,
  'index.bigb',
  {
    input_path_noext: 'index',
    convert_opts: {
      embed_includes: true,
    }
  }
)
assert_lib_ast('include: simple without parent in the include with embed includes',
  `= aa

bb

\\Include[include-two-levels]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('aa')]}),
    a('P', [t('bb')]),
    a('H', undefined, {level: [t('2')], title: [t('ee')]}),
    a('P', [t('ff')]),
    a('H', undefined, {level: [t('3')], title: [t('gg')]}),
    a('P', [t('hh')]),
  ],
  {
    convert_opts: { embed_includes: true },
    input_path_noext: 'index',
    filesystem: {
      'include-two-levels.bigb': `= ee

ff

== gg

hh
`,
    },
  }
)
assert_lib_ast('include: simple with parent in the include with embed includes',
  `= aa

bb

\\Include[include-two-levels-parent]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('aa')]}),
    a('P', [t('bb')]),
    a('H', undefined, {level: [t('2')], title: [t('Include two levels parent')]}),
    a('P', [t('h1 content')]),
    a('H', undefined, {level: [t('3')], title: [t('Include two levels parent h2')]}),
    a('P', [t('h2 content')]),
  ],
  include_opts
)
assert_lib_ast('include: simple with paragraph with no embed includes',
  `= Toplevel

bb

\\Include[notindex]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('Toplevel')]}),
    a('P', [t('bb')]),
    a('H', undefined, {level: [t('2')], title: [t('Notindex')]}),
    a('P', [
      a(
        'x',
        [t('This section is present in another page, follow this link to view it.')],
        {'href': [t('notindex')]}
      ),
    ]),
  ],
  {
    convert_before_norender: ['index.bigb', 'notindex.bigb'],
    convert_opts: { split_headers: true },
    filesystem: {
      'notindex.bigb': `= Notindex
`,
    },
    assert_xpath: {
      'index.html': [
        xpath_header(1, '', "x:a[@href='split.html' and text()='Toplevel']"),
        xpath_header(2, 'notindex', "x:a[@href='notindex.html' and text()='Notindex']"),
      ]
    },
    input_path_noext: 'index',
  },
)
// https://github.com/ourbigbook/ourbigbook/issues/74
assert_lib_ast('include: internal link to embed include header',
  `= aa

\\x[include-two-levels]

\\x[gg]

\\Include[include-two-levels]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('aa')]}),
    a('P', [
      a('x', undefined, {href: [t('include-two-levels')]}),
    ]),
    a('P', [
      a('x', undefined, {href: [t('gg')]}),
    ]),
  ].concat(include_two_levels_ast_args),
  Object.assign(
    {
      assert_xpath_stdout: [
        "//x:div[@class='p']//x:a[@href='#include-two-levels' and text()='ee']",
        "//x:div[@class='p']//x:a[@href='#gg' and text()='gg']",
      ],
      convert_opts: { split_headers: true },
    },
    include_opts
  ),
)
assert_lib_ast('include: multilevel with paragraph',
  `= aa

bb

\\Include[include-two-levels]

\\Include[include-one-level-1]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('aa')]}),
    a('P', [t('bb')]),
  ].concat(include_two_levels_ast_args)
  .concat([
    a('H', undefined, {level: [t('2')], title: [t('cc')]}),
    a('P', [t('dd')]),
  ]),
  include_opts
)
// https://github.com/ourbigbook/ourbigbook/issues/35
assert_lib_ast('include: simple no paragraph',
  `= aa

bb

\\Include[include-one-level-1]
\\Include[include-one-level-2]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('aa')]}),
    a('P', [t('bb')]),
    a('H', undefined, {level: [t('2')], title: [t('cc')]}),
    a('P', [t('dd')]),
    a('H', undefined, {level: [t('2')], title: [t('ee')]}),
    a('P', [t('ff')]),
  ],
  include_opts
)
assert_lib_ast('include: multilevel no paragraph',
  `= aa

bb

\\Include[include-two-levels]
\\Include[include-one-level-1]
`,
  [
    a('H', undefined, {level: [t('1')], title: [t('aa')]}),
    a('P', [t('bb')]),
  ].concat(include_two_levels_ast_args)
  .concat([
    a('H', undefined, {level: [t('2')], title: [t('cc')]}),
    a('P', [t('dd')]),
  ]),
  include_opts
)
// https://github.com/ourbigbook/ourbigbook/issues/23
assert_lib_error('include: with error reports error on the include source',
  `= aa

bb

\\Include[include-with-error]
`,
  3, 1, 'include-with-error.bigb',
  include_opts
)
const circular_entry = `= notindex

\\Include[include-circular]
`;
assert_lib_error('include: circular dependency loop 1 <-> 2',
  circular_entry,
  // TODO works from CLI call......... fuck, why.
  // Similar problem as in test below.
  //3, 1, 'include-circular.bigb',
  undefined, undefined, undefined,
  {
    convert_opts: {
      embed_includes: true,
      input_path_noext: 'notindex',
    },
    has_error: true,
    filesystem: {
      'notindex.bigb': circular_entry,
      'include-circular.bigb': `= include-circular

\\Include[notindex]
`
    }
  }
)
// TODO error this is legitimately failing on CLI, bad error messages show
// up on CLI reproduction.
// The root problem is that include_path_set does not contain
// include-circular-2.bigb, and that leads to several:
// ```
// file not found on database: "${target_input_path}", needed for toplevel scope removal
// on ToC conversion.
assert_lib_error('include: circular dependency loop 1 -> 2 <-> 3',
  `= Toplevel

\\Include[include-circular-1]
`,
  // 3, 1, 'include-circular-2.bigb',
  undefined, undefined, undefined,
  {
    embed_includes: true,
    has_error: true,
    input_path_noext: 'index',
    filesystem:  {
      'include-circular-1.bigb': `= bb

\\Include[include-circular-2]
`,
      'include-circular-2.bigb': `= cc

\\Include[include-circular-1]
`,

    }
  }
)
assert_lib_ast('include without parent header with embed includes',
  // https://github.com/ourbigbook/ourbigbook/issues/73
  `\\Include[include-one-level-1]
\\Include[include-one-level-2]
`,
  [
    // TODO this is what we really want.
    //a('Toc'),
    a('H', undefined, {level: [t('1')], title: [t('cc')]}),
    a('P', [t('dd')]),
    a('H', undefined, {level: [t('1')], title: [t('ee')]}),
    a('P', [t('ff')]),
  ],
  {
    //assert_xpath_stdout: [
    //  // TODO getting corrupt <hNaN>
    //  xpath_header(1, 'include-one-level-1'),
    //  xpath_header(1, 'include-one-level-2'),
    //],
    convert_opts: {
      embed_includes: true,
    }
  },
)
assert_lib_error('include: to file that exists in header title fails gracefully',
  // https://github.com/ourbigbook/ourbigbook/issues/195
  `= Toplevel

== \\Include[tmp2]
`,
  3, 4, 'tmp.bigb',
  {
    filesystem: {
      'tmp2.bigb': `= Tmp2
`
    },
    // TODO https://github.com/ourbigbook/ourbigbook/issues/342
    convert_opts: { ourbigbook_json: { lint: { filesAreIncluded: false } } },
    convert_before_norender: ['tmp2.bigb'],
    input_path_noext: 'tmp',
  }
)
assert_lib_error('include: to file that does not exist fails gracefully',
  `= h1

\\Include[asdf]
`,
  3, 1
)
assert_lib_error('include: to file that does exists without embed includes before extracting IDs fails gracefully',
  `= h1

\\Include[asdf]
`,
  3, 1, undefined, {
    // No error with this.
    //convert_before: ['asdf.bigb'],
    filesystem: {
      'asdf.bigb': '= asdf'
    }
  }
)
assert_lib('include: relative include in subdirectory',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[s1]
\\Include[top]
`,
      's1/index.bigb': `= Toplevel

\\Include[notindex]
`,
      's1/notindex.bigb': `= Notindex

\\Include[notindex2]

== Notindex h2`,
      's1/notindex2.bigb': `= Notindex2
`,
      // TODO https://github.com/ourbigbook/ourbigbook/issues/214
      'top.bigb': `= Top
`,
    },
    convert_dir: true,
    assert_xpath: {
      's1.html': [
        "//*[@id='-/toc']//x:a[@href='s1/notindex.html' and @data-test='0' and text()='Notindex']",
        "//*[@id='-/toc']//x:a[@href='s1/notindex2.html' and @data-test='1' and text()='Notindex2']",
        "//*[@id='-/toc']//x:a[@href='s1/notindex.html#notindex-h2' and @data-test='2' and text()='Notindex h2']",
        // TODO https://github.com/ourbigbook/ourbigbook/issues/214
        //"//*[@id='-/toc']//x:a[@href='../top.html' and @data-test='2' and text()='2. Top']",
      ],
    },
  }
)
assert_lib('include: from parent to subdirectory',
  // https://github.com/ourbigbook/ourbigbook/issues/116
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\x[subdir][toplevel to subdir]

\\x[subdir/h2][toplevel to subdir h2]

\\Include[subdir]
\\Include[subdir/notindex]
`,
      'subdir/index.bigb': `= Toplevel

== h2
`,
      'subdir/notindex.bigb': `= Notindex

== Notindex h2
`,
    },
    convert_dir: true,
    assert_xpath: {
      'index.html': [
        "//x:a[@href='subdir.html' and text()='toplevel to subdir']",
        "//x:a[@href='subdir.html#h2' and text()='toplevel to subdir h2']",
      ],
    },
  }
)
assert_lib('include: subdir index.bigb outputs to subdir without trailing slash with htmlXExtension=true',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
\\Include[subdir/notindex]
`,
      'subdir/index.bigb': `= Subdir

\\x[subdir/notindex][link to subdir notindex]

\\x[subdir/notindex-h2][link to subdir notindex h2]
`,
      'subdir/notindex.bigb': `= Notindex

== Notindex h2
`,
    },
    convert_dir: true,
    convert_opts: { htmlXExtension: true },
    assert_xpath: {
      'subdir.html': [
        "//x:a[@href='subdir/notindex.html' and text()='link to subdir notindex']",
        "//x:a[@href='subdir/notindex.html#notindex-h2' and text()='link to subdir notindex h2']" ,
      ],
    },
  }
)
assert_lib('include: subdir index.bigb outputs to subdir without trailing slash with htmlXExtension=false',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
\\Include[subdir/notindex]
`,
      'subdir/index.bigb': `= Subdir

\\x[subdir/notindex][link to subdir notindex]

\\x[subdir/notindex-h2][link to subdir notindex h2]
`,
      'subdir/notindex.bigb': `= Notindex

== Notindex h2
`,
    },
    convert_dir: true,
    convert_opts: { htmlXExtension: false },
    assert_xpath: {
      'subdir.html': [
        "//x:a[@href='subdir/notindex' and text()='link to subdir notindex']",
        "//x:a[@href='subdir/notindex#notindex-h2' and text()='link to subdir notindex h2']",
      ],
    },
  }
)
assert_lib('include: subdir index.bigb removes leading @ from links with the x_remove_leading_at option',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[@subdir]
\\Include[@subdir/@notindexat]
`,
      '@subdir/index.bigb': `= Subdir

\\x[notindex][link to subdir notindex]

\\x[notindex-h2][link to subdir notindex h2]

<@subdir/notindex>

\\Include[notindex]
`,
      '@subdir/notindex.bigb': `= Notindex

\\x[@subdir][link to subdir]

== Notindex h2
`,
      '@subdir/@notindexat.bigb': `= Notindexat

== Notindexat h2
`,
    },
    convert_dir: true,
    convert_opts: {
      x_remove_leading_at: true,
      x_leading_at_to_web: false,
    },
    assert_xpath: {
      '@subdir.html': [
        "//x:a[@href='subdir/notindex.html' and text()='link to subdir notindex']",
        "//x:a[@href='subdir/notindex.html#notindex-h2' and text()='link to subdir notindex h2']" ,
      ],
      '@subdir/notindex.html': [
        "//x:a[@href='../subdir.html' and text()='link to subdir']",
        xpath_header_parent(1, 'notindex', '../index.html', 'Home'),
      ],
    },
  }
)
assert_lib('include: subdir index.bigb outputs to subdir.html when there is a toplevel header',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
`,
      'subdir/index.bigb': `= Subdir

Hello world
`,
    },
    convert_dir: true,
    assert_xpath: {
      'subdir.html': [
        "//x:div[@class='p' and text()='Hello world']",
      ],
    },
  }
)
// This is forbidden by default lintings (files must start with h1 and files must be included)
// and allowing it would require a bit more option work. I don't think we care enough for now.
//assert_lib('include: subdir index.bigb outputs to subdir.html when there is no toplevel header',
//  // https://github.com/ourbigbook/ourbigbook/issues/247
//  {
//    filesystem: {
//      'subdir/index.bigb': `Hello world
//`,
//    },
//    convert_dir: true,
//    assert_xpath: {
//      'subdir.html': [
//        "//x:div[@class='p' and text()='Hello world']",
//      ],
//    },
//  }
//)
assert_lib('include: include of a header with a tag or child in a third file does not blow up',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'notindex.bigb': `= Notindex
{child=notindex2}
{tag=notindex2}
`,
      'notindex2.bigb': `= Notindex 2
`,
    },
    convert_dir: true,
    convert_opts: { ourbigbook_json: { enableArg: { 'H': { 'child': true } } } },
  }
)
assert_lib(
  // https://github.com/ourbigbook/ourbigbook/issues/123
  'include: includers should show as a parents of the includee',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[included-by-index]
`,
  'included-by-index.bigb': `= Included by index
`,
    },
    assert_xpath: {
      'included-by-index.html': [
        xpath_header_parent(1, 'included-by-index', 'index.html', 'Home'),
      ],
    }
  }
)
assert_lib(
  'include: incoming links: does not generate an incoming links entry',
  {
    convert_dir: true,
    convert_opts: {
      split_headers: true,
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[included-by-index]
`,
  'included-by-index.bigb': `= Included by index
`,
    },
    assert_not_xpath: {
      'included-by-index.html': [
        `//x:h2[@id='-/incoming-links']`,
      ],
    }
  }
)
assert_lib('include: parent_id option',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
      'notindex2.bigb': `= Notindex2
`,
    },
    convert_before: [
      'notindex2.bigb',
    ],

    // This setup is to only render notindex2.bigb with that parent_id,
    // not index.bigb nor notindex.bigb, which leads to an infinite loop.
    convert_before_norender: [ 'index.bigb', 'notindex.bigb' ],
    convert_opts: {
      parent_id: 'notindex',
      // Not ideal, but it is impossible to test this otherwise:
      // * parent_id only affects render and not the DB (for web usage)
      // * if we were to include notindex2.bigb, it would a have similar effect
      //   and possibly hide the effect of parent_id
      ourbigbook_json: { lint: { filesAreIncluded: false } },
    },

    assert_xpath: {
      'notindex2.html': [
        xpath_header_parent(1, 'notindex2', 'notindex.html', 'Home'),
      ],
    },
  }
)

// OurBigBookExample
assert_lib_ast('OurBigBookExample: basic',
  `\\OurBigBookExample[[aa \\i[bb] cc]]`,
  [
    // TODO get rid of this paragaraph.
    a('P', [
      a('C', [t('aa \\i[bb] cc')]),
      a('P', [t('which renders as:')]),
      a('Q', [
        // TODO get rid of this paragaraph.
        a('P', [
          t('aa '),
          a('i', [t('bb')]),
          t(' cc'),
        ])
      ]),
    ])
  ],
)
assert_lib('OurBigBookExample: that links to id in another file',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[abc]
\\Include[notindex]
`,
      'abc.bigb': `= Abc

\\OurBigBookExample[[\\x[notindex\\]]]
`,
      'notindex.bigb': `= notindex h1
`,
    },
    convert_dir: true,
    assert_xpath: {
      'abc.html': [
        "//x:a[@href='notindex.html' and text()='notindex h1']",
      ],
    },
  },
)
for (const ext of ['md', 'markdown']) {
  assert_lib(`OurBigBookExample: BigB content with a ${ext} input path`, {
    stdin: '\\OurBigBookExample[[aa \\i[bb] cc]]',
    convert_opts: { input_path: `example.${ext}` },
    assert_xpath_stdout: ["//x:blockquote//x:i[text()='bb']"],
  })
}

// passthrough
assert_lib('passthrough: basic',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `\\passthrough[[<div id="my-passthrough"></div>]]
`,
    },
    assert_xpath: {
      'index.html': [
        "//x:div[@id='my-passthrough']",
      ],
    },
  }
)
assert_lib('passthrough: xss_safe',
  {
    convert_dir: true,
    convert_opts: { xss_safe: true },
    filesystem: {
      'index.bigb': `\\passthrough[[<div id="my-passthrough"></div>]]
`,
    },
    assert_xpath: {
      'index.html': [
        `//x:pre//x:code[text()='<div id="my-passthrough"></div>']`,
      ],
    },
  }
)

// ID auto-generation.
// https://docs.ourbigbook.com/automatic-id-from-title
assert_lib_ast('id autogen: without title',
  '\\P[aa]\n',
  [a('P', [t('aa')], {}, {id: '-/1'})],
)
assert_lib_error('id autogen: conflict with previous autogenerated id',
  `\\P[aa]

\\P[bb]{id=-/1}`,
  3, 1
)
assert_lib_error('id autogen: conflict with later autogenerated id',
  `\\P[aa]{id=-/1}

\\P[bb]`,
  1, 1
)
assert_lib_error('id autogen: cannot be empty simple',
  `= Toplevel

==${' '}
`,
  3, 1
)
assert_lib_error('id autogen: cannot be empty with scope',
  `= Toplevel

== Asdf
{scope}

=== .
`,
  6, 1
)
// https://github.com/ourbigbook/ourbigbook/issues/4
assert_lib_ast('id autogen: nested',
  '\\Q[\\P[aa]]\n\n\\P[bb]\n',
  [
    a('Q', [
        a('P', [t('aa')], {}, {id: '-/2'})
      ],
      {},
      {id: '-/1'}
    ),
    a('P', [t('bb')], {}, {id: '-/3'}),
  ],
)
assert_lib_ast('id autogen: unicode normalize',
  // 00C9: Latin capital letter E with acute
  // 00DE: capital Thorn: https://en.wikipedia.org/wiki/Thorn_(letter)
  // 0141: capital L with a stroke: https://en.wikipedia.org/wiki/%C5%81
  // 0152: Latin capital ligature oe: https://en.wikipedia.org/wiki/%C5%92
  // 0152: capital ligature oe (ethel): https://en.wikipedia.org/wiki/%C5%92
  // 0391: capital alpha: https://en.wikipedia.org/wiki/Alpha[].
  // 03B1: lowercase alpha
  // 2013: en-dash -> -
  // 2014: em-dash -> -
  // 2212: Unicode minus sign
  // 4F60: Chinese ni3 (you): https://en.wiktionary.org/wiki/%E4%BD%A0
  `= 0\u{2013}A.\u{4F60}\u{00C9}\u{2014}\u{0141}\u{0152}y++z\u{00DE}\u{0391}\u{2212}

\\x[0-a-\u{4F60}e-loey-plus-plus-zth-alpha-minus]
`,
  [
    a('H', undefined, {title: [t('0\u{2013}A.\u{4F60}\u{00C9}\u{2014}\u{0141}\u{0152}y++z\u{00DE}\u{0391}\u{2212}')]}, {id: '0-a-\u{4F60}e-loey-plus-plus-zth-alpha-minus'}),
    a('P', [
      a('x', undefined, {href: [t('0-a-\u{4F60}e-loey-plus-plus-zth-alpha-minus')]})
    ])
  ],
)
assert_lib_ast('id autogen: unicode no normalize',
  `= 0A.你ÉŁŒy++z

\\x[0a-你éłœy-z]
`,
  [
    a('H', undefined, {title: [t('0A.你ÉŁŒy++z')]}, {id: '0a-你éłœy-z'}),
    a('P', [
      a('x', undefined, {href: [t('0a-你éłœy-z')]})
    ])
  ],
  { convert_opts: { ourbigbook_json: { id: { normalize: { latin: false, punctuation: false } } } } }
)
assert_lib_ast('id autogen: with disambiguate',
  `= ab
{disambiguate=cd}

\\x[ab-cd]
`,
  [
    a('H', undefined, {title: [t('ab')], disambiguate: [t('cd')]}, {id: 'ab-cd'}),
    a('P', [
      a('x', undefined, {href: [t('ab-cd')]})
    ])
  ],
)
assert_lib('id autogen: with undefined reference in title fails gracefully',
  {
    convert_dir: true,
    // The link, title dependency and implicit tag each report the undefined target.
    assert_check_db_errors: 3,
    filesystem: {
      'index.bigb': `= Toplevel

== asdf \\x[reserved-undefined]
`,
    },
  }
)
assert_lib('id autogen: with only x in title and reference to self works fine',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

== \\x[reserved-undefined]
`,
    },
  }
)
// https://github.com/ourbigbook/ourbigbook/issues/45
assert_lib_ast('id autogen: with nested elements does an id conversion and works',
  `= ab \`cd\` ef

\\x[ab-cd-ef]
`,
  [
    a(
      'H',
      undefined,
      {
        level: [t('1')],
        title: [
          t('ab '),
          a('c', [t('cd')]),
          t(' ef'),
        ],
      },
      {
        id: 'ab-cd-ef',
      }
    ),
    a('P', [
      a('x', undefined, { href: [t('ab-cd-ef')]}),
    ]),
  ]
)

// check_db lib

// ID conflicts.
assert_lib_error('id conflict: with previous id on the same file',
  `= tmp

== tmp 2

== tmp 2
`,
  5, 1, 'index.bigb',
  {
    error_message: ourbigbook.duplicateIdErrorMessage('tmp-2', 'index.bigb', 3, 1),
    input_path_noext: 'index',
  },
)
assert_lib_ast('id conflict: with id on another file simple',
  // https://github.com/ourbigbook/ourbigbook/issues/201
  `= Toplevel

== Notindex h2
`,
  undefined,
  {
    convert_before: ['index.bigb', 'notindex.bigb'],
    // Multiple errors because the duplicated header is also spotted as having multiple parents.
    // Not in the modd
    assert_check_db_errors: 5,
    filesystem: {
      'notindex.bigb': `= Notindex

== Notindex h2
`,
    },
    input_path_noext: 'index'
  }
)
assert_lib_ast('id conflict: with id on another file where conflict header has a child header',
  // Bug introduced at ef9e2445654300c4ac41e1d06d3d2a1889dd0554
  `= Toplevel

== aa
`,
  undefined,
  {
    convert_before_norender: ['index.bigb', 'notindex.bigb'],
    assert_check_db_errors: 5,
    filesystem: {
      'notindex.bigb': `= Notindex

== aa

=== bb
`,
    },
    input_path_noext: 'index'
  }
)
assert_lib('id conflict: on file with the same toplevel_id as another',
  {
    convert_dir: true,
    assert_check_db_errors: 2,
    filesystem: {
      'index.bigb': `= Notindex

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
    },
  }
)

// titleToId
assert_equal('titleToId with hyphen', ourbigbook.titleToId('.0A. - z.a Z..'), '0a-z-a-z');
assert_equal('titleToId with unicode chars', ourbigbook.titleToId('0A.你好z'), '0a-你好z');

// Toplevel.
assert_lib_ast('toplevel: arguments',
  `{title=aaa}

bbb
`,
  a('Toplevel', [a('P', [t('bbb')])], {'title': [t('aaa')]}),
  {toplevel: true}
)
assert_lib_error('toplevel explicit content',
  `[]`, 1, 1,
)
// https://github.com/ourbigbook/ourbigbook/issues/10
assert_lib_error('explicit toplevel macro',
  `\\toplevel`, 1, 1,
)

// split_headers
// A split headers hello world.
assert_lib_ast('one paragraph implicit split headers',
  'ab\n',
  [a('P', [t('ab')])],
  {
    convert_opts: { split_headers: true },
    input_path_noext: 'notindex',
  }
)

// Errors. Check that they return gracefully with the error line number,
// rather than blowing up an exception, or worse, not blowing up at all!
assert_lib_ast('backslash without macro', '\\ a', [a('P', [t(' a')])],);
assert_lib_error('unknown macro without args', '\\reserved_undefined', 1, 1);
assert_lib_error('unknown macro with positional arg', '\\reserved_undefined[aa]', 1, 1);
assert_lib_error('unknown macro with named arg', '\\reserved_undefined{aa=bb}', 1, 1);
assert_lib_error('too many positional arguments', '\\P[ab][cd]', 1, 7);
assert_lib_error('unknown named macro argument', '\\c{reserved_undefined=abc}[]', 1, 4);
assert_lib_error('missing mandatory positional argument href of a', '\\a', 1, 1);
assert_lib_error('missing mandatory positional argument level of h', '\\H', 1, 1);
assert_lib_error('stray open positional argument start', 'a[b\n', 1, 2);
assert_lib_error('stray open named argument start', 'a{b\n', 1, 2);
assert_lib_error('argument without close empty', '\\c[\n', 1, 3);
assert_lib_error('argument without close nonempty', '\\c[ab\n', 1, 3);
assert_lib_error('stray positional argument end', 'a]b', 1, 2);
assert_lib_error('stray named argument end}', 'a}b', 1, 2);
assert_lib_error('unterminated literal positional argument', '\\c[[\n', 1, 3);
assert_lib_error('unterminated literal named argument', '\\Image[img.png]{external}{description=\n', 1, 26);
assert_lib_error('unterminated shorthand inline code', '`\n', 1, 1);
assert_lib_error('unterminated shorthand link', '<ab', 1, 1);
assert_lib_error('unescaped trailing backslash', '\\', 1, 1);

// API minimal tests.
it(`lib: x does not blow up without ID provider`, async function () {
  const out = await ourbigbook.convert(`= h1

\\x[h2]

== h2
`, {'body_only': true})
})

// TODO
const bigb_input = fs.readFileSync(path.join(__dirname, 'test_bigb_output.bigb'), ourbigbook_nodejs_webpack_safe.ENCODING)
assert_lib('bigb output: format is unchanged for the preferred format',
  // https://github.com/ourbigbook/ourbigbook/issues/83
  {
    stdin: bigb_input,
    assert_bigb_stdout: bigb_input,
    input_path_noext: 'index',
    convert_dir: true,
    filesystem: {
      'test-bigb-output-2.bigb': '= Test bigb output 2\n',
      'test-bigb-output-3.bigb': '= Test bigb output 3\n',
      'Tank_man_standing_in_front_of_some_tanks.jpg': '',
      'not-index.bigb': '',
      'file_demo/hello_world.js': '',
      'ourbigbook.json': `{
  "media-providers": {
    "github": {
      "remote": "mygithubusername/media"
    }
  }
}
`
    }
  },
)
assert_lib('bigb output: link to empty toplevel header does not blow up',
  {
    stdin: `=${' '}

<>
`,
    assert_bigb_stdout: `=${' '}

<>
`,
    input_path_noext: 'index',
  },
)
assert_lib('bigb output: inline sane macro simple',
  {
    stdin: `Test sane only inline: \\testSaneOnly[inside TestSaneOnly inline]\n`,
    assert_bigb_stdout: `Test sane only inline: \\testSaneOnly[inside TestSaneOnly inline]\n`,
  }
)
assert_lib('bigb output: double br does not render as a double newline paragraph',
  {
    stdin: `ab\\br[]\\br[]cd`,
    assert_bigb_stdout: `ab
\\br[]cd
`,
  }
)
assert_lib('bigb output: br at start of argument gets rendered explicitly',
  {
    stdin: `\\TestSaneOnly[\\br[]ab]\n`,
    assert_bigb_stdout: `\\TestSaneOnly[\\br[]ab]\n`
  }
)
assert_lib('bigb output: br at end of argument gets rendered explicitly',
  {
    stdin: `\\TestSaneOnly[ab\\br[]]\n`,
    assert_bigb_stdout: `\\TestSaneOnly[ab\\br[]]\n`
  }
)
assert_lib('bigb output: br before block macro gets rendered explicitly',
  {
    stdin: `ab\\br[]\\TestSaneOnly[]\n`,
    assert_bigb_stdout: `ab\\br[]
\\TestSaneOnly[]\n`,
  }
)
assert_lib('bigb output: br after block macro gets rendered explicitly',
  {
    stdin: `\\TestSaneOnly[]\\br[]ab\n`,
    assert_bigb_stdout: `\\TestSaneOnly[]
\\br[]ab\n`,
  }
)
assert_lib('bigb output: named args are ordered alphabetically except title, id and disambiguate are on top',
  {
    stdin: `\\Image[http://example.com]{description=My description}{title=My title}{border}{id=asdf}\n`,
    assert_bigb_stdout: `\\Image[http://example.com]
{title=My title}
{id=asdf}
{border}
{description=My description}
`,
  }
)
assert_lib('bigb output: space after macro argument before newline',
  {
    stdin: `\\TestSaneOnly[ab]\u{20}

\\TestSaneOnly[cd]
`,
    assert_bigb_stdout: `\\TestSaneOnly[ab]
\u{20}

\\TestSaneOnly[cd]
`,
  }
)
assert_lib('bigb output: non-space after macro argument before newline',
  {
    stdin: `\\TestSaneOnly[ab]x

\\TestSaneOnly[cd]
`,
    assert_bigb_stdout: `\\TestSaneOnly[ab]
x

\\TestSaneOnly[cd]
`,
  }
)
assert_lib('bigb output: br in the middle of text gets converted to newline',
  {
    stdin: `ab\\br[]cd\n`,
    assert_bigb_stdout: `ab\ncd\n`
  }
)
assert_lib('bigb output: text block text block text',
  {
    stdin: `txt1\\TestSaneOnly[blk1]txt2\\TestSaneOnly[blk2]txt3\n`,
    assert_bigb_stdout: `txt1
\\TestSaneOnly[blk1]
txt2
\\TestSaneOnly[blk2]
txt3
`,
  }
)
assert_lib('bigb output: adds newlines around positional arguments that contain block',
  {
    stdin: `\\TestSaneOnly[\\TestSaneOnly[txt]]\n`,
    assert_bigb_stdout: `\\TestSaneOnly[
\\TestSaneOnly[txt]
]
`,
  }
)
assert_lib('bigb output: adds newlines around named arguments that contain block',
  {
    stdin: `\\TestSaneOnly{named=\\TestSaneOnly[txt]}\n`,
    assert_bigb_stdout: `\\TestSaneOnly{named=
\\TestSaneOnly[txt]
}
`,
  }
)
assert_lib_stdin('bigb output: converts plaintext literal arguments to arguments with escapes when possible',
  `\\TestSaneOnly[[\\ [ ] { } < \` $]]

\\TestSaneOnly[[* *]]

\\TestSaneOnly[[= =]]

\\TestSaneOnly[[|| ||]]

\\TestSaneOnly[[| |]]

\\TestSaneOnly[\\\\ \\[ \\] \\{ \\} \\< \\\` \\$ \\i[asdf]]

\\TestSaneOnly[\\* \\i[asdf]]

\\TestSaneOnly[\\= \\i[asdf]]

\\TestSaneOnly[\\|| \\i[asdf]]

\\TestSaneOnly[\\| \\i[asdf]]
`,
  {
    assert_bigb_stdout: `\\TestSaneOnly[\\\\ \\[ \\] \\{ \\} \\< \\\` \\$]

\\TestSaneOnly[\\* \\*]

\\TestSaneOnly[\\= =]

\\TestSaneOnly[\\|| ||]

\\TestSaneOnly[\\| |]

\\TestSaneOnly[\\\\ \\[ \\] \\{ \\} \\< \\\` \\$ \\i[asdf]]

\\TestSaneOnly[\\* \\i[asdf]]

\\TestSaneOnly[\\= \\i[asdf]]

\\TestSaneOnly[\\|| \\i[asdf]]

\\TestSaneOnly[\\| \\i[asdf]]
`,
  },
)
assert_lib_stdin('bigb output: converts sane refs to shorthand ones',
  `= Animal

\\x[black-cat]

\\x[black-cat]{c}

\\x[black-cat]{p}

== Black cat
`,
  {
    assert_bigb_stdout: `= Animal

<black cat>

<Black cat>

<black cats>

== Black cat
`
  },
)
assert_lib_stdin('bigb output: adds newlines to start and end of multiline arguments',
  `\\TestSaneOnly[Positional oneline first]

\\TestSaneOnly[Positional multiline first

Positional multiline second]

\\Image[a.png]
{description=Named oneline first}

\\Image[a.png]
{description=Named multiline first

Named multiline second}
`,
  {
    assert_bigb_stdout: `\\TestSaneOnly[Positional oneline first]

\\TestSaneOnly[
Positional multiline first

Positional multiline second
]

\\Image[a.png]
{description=Named oneline first}

\\Image[a.png]
{description=
Named multiline first

Named multiline second
}
`,
    filesystem: {
      'a.png': '',
    }
  },
)
assert_lib_stdin('bigb output: nested sane list followed by paragraph',
  `aaa

* bbb
  \\Ul[
  * ccc
  ]

ddd
`,
  {
    assert_bigb_stdout: `aaa

* bbb
  * ccc

ddd
`
  },
)
assert_lib_stdin('bigb output: list at the end of article does not lead to double trailing newlines',
  `aaa

* bbb
* ccc
`,
  {
    assert_bigb_stdout: `aaa

* bbb
* ccc
`
  },
)
assert_lib('bigb output: checks target IDs to decide between plural or not on converting non magic to magic links',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\x[dog]

\\x[dog]{p}

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Dog

== Dogs
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<dog>

<dog>{p}

\\Include[notindex]
`,
    }
  }
)
assert_lib('bigb output: include with parent',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]{parent}
`,
      'notindex.bigb': `= Notindex
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

\\Include[notindex]{parent}
`,
    }
  }
)
assert_lib('bigb output: unused ID check does not blow up across files with magic plural',
  {
    filesystem: {
      'index.bigb': `= Toplevel

<dogs>

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Dog
`,
    },
    convert_dir: true,
    convert_opts: { output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK },
  }
)
assert_lib('bigb output: x uses text conversion as the target link',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\x[dog-and-cat]{c}{p}

\\x[asdf-asdf]

\\x[matching-id]

\\x[plural-apples]

<plural apples>

<accounts>

\\Include[notindex]
\\Include[accounts]
`,
      'notindex.bigb': `= Notindex

== Dog $and$ Cat

== Qwer Qwer
{id=asdf-asdf}

== Matching ID
{id=matching-id}

== Plural Apples
{id=plural-apples}
`,
      'accounts.bigb': `= My accounts
`
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<Dog and Cats>

<asdf asdf>

<matching ID>

<plural Apples>

<plural Apples>

<accounts>

\\Include[notindex]
\\Include[accounts]
`,
    }
  }
)
assert_lib('bigb output: x magic input across files',
  {
    filesystem: {
      'index.bigb': `= Toplevel

<Dog and cat>

<Dog and cats>

<Uppercase>

<uppercase>

<Lowercase>

<lowercase>

<my plurals>

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Dog and cat

== Uppercase
{c}

== lowercase
{c}

== My plurals
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<Dog and cat>

<Dog and cats>

<Uppercase>

<Uppercase>

<lowercase>

<lowercase>

<my plurals>

\\Include[notindex]
`,
    }
  }
)
assert_lib('bigb output: x to disambiguate',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\x[python-animal]

\\x[python-animal]{p}

<python animal>

<Python (animal)>

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Python
{disambiguate=animal}
`,
    },
    convert_dir: true,
    // TODO maybe https://github.com/ourbigbook/ourbigbook/issues/244
    assert_bigb: {
      'index.bigb': `= Toplevel

<python (animal)>

\\x[python-animal]{p}

<python (animal)>

<Python (animal)>

\\Include[notindex]
`,
    }
  }
)
for (const [name, input_path, source, expectedLink] of [
  ['filename', 'homology.bigb', '= Homology\n{disambiguate=mathematics}\n\nSee <homology>.\n', '<homology>'],
  ['explicit ID', 'index.bigb', '= Root\n\n== Homology\n{id=homology}\n{disambiguate=mathematics}\n\nSee <homology>.\n', '<homology>'],
  ['generated ID', 'index.bigb', '= Root\n\n== Homology\n{disambiguate=mathematics}\n\nSee <homology (mathematics)>.\n', '<homology (mathematics)>'],
]) {
  it(`bigb output: disambiguation preserves ${name} link targets on round trip`, async () => {
    const options = { input_path, body_only: true }
    const before = {}
    const originalHtml = await ourbigbook.convert(source, options, before)
    assert.deepStrictEqual(before.errors, [])
    const converted = {}
    const bigb = await ourbigbook.convert(source, {
      ...options, output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK,
    }, converted)
    assert.deepStrictEqual(converted.errors, [])
    assert(bigb.includes(`See ${expectedLink}.`), bigb)
    const after = {}
    const roundTripHtml = await ourbigbook.convert(bigb, options, after)
    assert.deepStrictEqual(after.errors, [])
    assert.strictEqual(roundTripHtml, originalHtml)
  })
}
it('bigb output: scoped links to quoted titles resolve after a round trip', async () => {
  const source = String.raw`= Home

See <Books/Some title>, </Books/Some title>, <Books/Some titles> and \x[books/some-title][custom].

== Books
{scope}

=== "Some" title
`
  const options = { input_path: 'index.bigb', body_only: true }
  const converted = {}
  const bigb = await ourbigbook.convert(source, {
    ...options, output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK,
  }, converted)
  assert.deepStrictEqual(converted.errors, [])
  const after = {}
  const html = await ourbigbook.convert(bigb, options, after)
  assert.deepStrictEqual(after.errors, [])
  assert_xpath('//x:div[@class="p"]/x:a[@href="#books/some-title"]', html, { count: 4 })
})
it('bigb output: scoped plural link preserves a title ending in punctuation on round trip', async () => {
  const source = `= Home

<numerical-analysis-spring-2022/power-iteration-2022-03-07-lecture-notes>[author attribution]{ref}

== Numerical Analysis, Spring 2022
{scope}

=== Power iteration (2022-03-07 lecture notes)
{c}
`
  const options = { input_path: 'index.bigb', body_only: true }
  const before = {}
  const originalHtml = await ourbigbook.convert(source, options, before)
  assert.deepStrictEqual(before.errors, [])
  const linkXpath = '//x:a[@class="ref-trigger" and @href="#numerical-analysis-spring-2022/power-iteration-2022-03-07-lecture-notes"]'
  assert_xpath(linkXpath, originalHtml)
  const converted = {}
  const bigb = await ourbigbook.convert(source, {
    ...options, output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK,
  }, converted)
  assert.deepStrictEqual(converted.errors, [])
  assert(bigb.includes('<numerical-analysis-spring-2022/Power iteration (2022-03-07 lecture notes)>[author attribution]{ref}'), bigb)
  const after = {}
  const roundTripHtml = await ourbigbook.convert(bigb, options, after)
  assert.deepStrictEqual(after.errors, [])
  assert_xpath(linkXpath, roundTripHtml)
})

assert_lib('bigb output: cross-file link to disambiguated filename ID', {
  filesystem: {
    'index.bigb': '= Root\n\nSee <homology>.\n\n\\Include[homology]\n',
    'homology.bigb': '= Homology\n{disambiguate=mathematics}\n',
  },
  convert_dir: true,
  assert_bigb: {
    'index.bigb': '= Root\n\nSee <homology>.\n\n\\Include[homology]\n',
  },
})
assert_lib('bigb output: x to plural disambiguate',
  // Happens notably with pluralize false plural bugs such as "Mathematics".
  {
    filesystem: {
      'index.bigb': `= Toplevel

<field cats>

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Field
{disambiguate=cats}
`,
    },
    convert_dir: true,
    // TODO maybe https://github.com/ourbigbook/ourbigbook/issues/244
    assert_bigb: {
      'index.bigb': `= Toplevel

<field (cats)>

\\Include[notindex]
`,
    }
  }
)
assert_lib('bigb output: x to scope',
  {
    filesystem: {
      'index.bigb': `= Toplevel

<my dog/pit bull>

<my dog/Pit bull>

<my dog/pit bulls>

<fruit/banana>

<fruit/orange>

\\Include[animal]

== Fruit
{scope}

<banana>

<bananas>

<car/ferrari>

=== Banana

=== Orange
{id=orange}

== Car
{scope}

=== Ferrari
`,
      'animal.bigb': `= Animal

== My dog
{scope}

=== Pit bull
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<my dog/pit bull>

<my dog/Pit bull>

<my dog/pit bulls>

<fruit/banana>

<fruit/orange>

\\Include[animal]

== Fruit
{scope}

<banana>

<bananas>

<car/ferrari>

=== Banana

=== Orange
{id=orange}

== Car
{scope}

=== Ferrari
`,
    }
  }
)
assert_lib('bigb output: x with leading slash to escape scope',
  {
    filesystem: {
      'index.bigb': `= Toplevel

== Fruit
{scope}

=== Fruit
{scope}

<fruit>

</fruit>
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

== Fruit
{scope}

=== Fruit
{scope}

<fruit>

</fruit>
`,
    }
  }
)
assert_lib('bigb output: magic x in subdir scope',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[myscope/notindex]
\\Include[myscope/notindex2]
`,
      'myscope/notindex.bigb': `= Toplevel

<dog>
`,
      'myscope/notindex2.bigb': `= Animal

== Dog
`,
    },
    convert_dir: true,
    assert_bigb: {
      'myscope/notindex.bigb': `= Toplevel

<dog>
`,
    }
  }
)
assert_lib('bigb output: magic x to image',
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Toplevel

<image My dog>

\\Image[dog.jpg]
{title=My dog}

<video My cat>

\\Video[dog.jpg]
{title=My cat}
`,
      'dog.jpg': '',
    },
    convert_dir: true,
    assert_bigb: {
      'notindex.bigb': `= Toplevel

<image My dog>

\\Image[dog.jpg]
{title=My dog}

<video My cat>

\\Video[dog.jpg]
{title=My cat}
`,
    }
  }
)
assert_lib('bigb output: x to slash in title',
  // We have to remove slashes, otherwise it searches for scopes instead.
  // Don't have a solution for that now.
  {
    filesystem: {
      'index.bigb': `= Toplevel

<my title>

== My/title
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<my title>

== My/title
`,
    }
  }
)
assert_lib('bigb output: id from filename',
  // We have to remove slashes, otherwise it searches for scopes instead.
  // Don't have a solution for that now.
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'notindex.bigb': `= Toplevel

<notindex2>
`,
      'notindex2.bigb': `= My notindex2
`
    },
    convert_dir: true,
    assert_bigb: {
      'notindex.bigb': `= Toplevel

<notindex2>
`,
    }
  }
)
assert_lib('bigb output: tuberculosis pluralize fail',
  // Was blowing up on pluralize failures. Notably, pluralize is wrong for every -osis suffix,
  // common in scientific literature. This is the current buggy behaviour of pluralize:
  // https://github.com/plurals/pluralize/issues/172
  //
  // So for now, if pluralize is wrong, we just abort and do a sane link.
  //
  //> pluralize('tuberculosis', 1)
  // 'tuberculosi'
  // > pluralize('tuberculosis', 2)
  // 'tuberculoses'
  // > pluralize('tuberculoses', 2)
  // 'tuberculoses'
  // > pluralize('tuberculoses', 1)
  // 'tuberculose'
  {
    filesystem: {
      'index.bigb': `= Toplevel

\\x[tuberculosis]{id=x1}

\\x[tuberculosis]{p}{id=x2}

\\x[tuberculosis]{magic}{id=x3}

== Tuberculosis
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<tuberculosis>{id=x1}

\\x[tuberculosis]{id=x2}{p}

<tuberculosis>{id=x3}

== Tuberculosis
`,
    },
  }
)
assert_lib('bigb output: acronym plural',
  // https://github.com/plurals/pluralize/issues/127
  {
    filesystem: {
      'index.bigb': `= Toplevel

== PC

<PCs>
`,
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

== PC

<PCs>
`,
    }
  }
)
assert_lib('bigb output: to file',
  {
    filesystem: {
      'index.bigb': `= Toplevel

<path/to/my file>{file}

== path/to/my file
{file}
`,
      'path/to/my file': '',
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<path/to/my file>{file}

== path/to/my file
{file}
`,
    }
  }
)
assert_lib('bigb output: to explicit id with slash',
  {
    filesystem: {
      'index.bigb': `= Toplevel

<asdf/qwer>

== Qwer
{id=asdf/qwer}
`,
      'path/to/my file': '',
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<asdf/qwer>

== Qwer
{id=asdf/qwer}
`,
    }
  }
)
assert_lib('bigb output: x do not change capitalization if the first ast is not plaintext',
  {
    filesystem: {
      'index.bigb': `= Toplevel

<so 3>

== $SO(3)$
`,
      'path/to/my file': '',
    },
    convert_dir: true,
    assert_bigb: {
      'index.bigb': `= Toplevel

<SO(3)>

== $SO(3)$
`,
    }
  }
)
assert_lib_error('bigb output: x to undefined does not blow up',
  `<asdf>`,
  1, 2, undefined,
  {
    convert_opts: { output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK },
  }
)
assert_lib_error('bigb output: undefined tag does not blow up',
  `= My header
{tag=Asdf}`,
  2, 1, undefined,
  {
    convert_opts: { output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK },
  }
)
assert_lib_error('bigb output: newline in header title fails gracefully',
  `\\H[1][ab
cd]`,
  2, 1, undefined,
  {
    convert_opts: { output_format: ourbigbook.OUTPUT_FORMAT_OURBIGBOOK },
    error_message: 'argument "title" of macro \\H cannot contain the macro \\br',
  }
)
assert_lib('bigb output: x convert parent, tag and child IDs to shorthand magic',
  {
    filesystem: {
      'index.bigb': `= Toplevel

= My \\i[h2] é \\}
{disambiguate=dis}
{parent=}

= My h3
{parent=my-h2-e-dis}
{tag=my-h2-e-dis}

= Myscope
{parent=}
{scope}

= Myscope
{parent=myscope}

= Escape scope
{parent=/myscope}
`,
    },
    convert_dir: true,
    convert_opts: { ourbigbook_json: { enableArg: { 'H': { 'child': true } } } },
    assert_bigb: {
      'index.bigb': `= Toplevel

= My \\i[h2] é \\}
{disambiguate=dis}
{parent}

= My h3
{parent=My h2 é (dis)}
{tag=My h2 é (dis)}

= Myscope
{parent}
{scope}

= Myscope
{parent=Myscope}

= Escape scope
{parent=/Myscope}
`,
    }
  }
)
assert_lib('bigb output: header parent simple works',
  {
    stdin: `= Toplevel

== H2

= H3
{parent=H2}
`,
    assert_bigb_stdout: `= Toplevel

== H2

= H3
{parent=H2}
`,
  }
)
assert_lib('bigb output: header tag works does not blow up',
  {
    stdin: `= Toplevel

== H2

=== H3
{tag=H2}
`,
    assert_bigb_stdout: `= Toplevel

== H2

=== H3
{tag=H2}
`,
  }
)
assert_lib('bigb output: split_headers',
  {
    convert_opts: { split_headers: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

Paragraph in notindex.

== Notindex 2

Paragraph in notindex 2.

= Notindex 3
{parent=Notindex 2}

Paragraph in notindex 3.
`,
    },
    assert_bigb: {
      'notindex.bigb': `= Notindex

Paragraph in notindex.

== Notindex 2

Paragraph in notindex 2.

= Notindex 3
{parent=Notindex 2}

Paragraph in notindex 3.
`,
      'notindex-split.bigb': `= Notindex

Paragraph in notindex.
`,
      'notindex-2.bigb': `= Notindex 2

Paragraph in notindex 2.
`,
      // Parent is auto-removed on splits.
      'notindex-3.bigb': `= Notindex 3

Paragraph in notindex 3.
`,
    }
  }
)
assert_lib('bigb output: split media paths stay relative to the original source directory',
  {
    convert_opts: { split_headers: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': '= Home\n\n\\Include[subdir/paper]\n',
      'subdir/paper.bigb': `= Paper
{scope}

== Question
{scope}

=== Solution

\\Image[diagram.svg]

\\image[diagram.svg]

\\Video[clip.mp4]

\\Image[/subdir/diagram.svg]

\\Image[https://example.com/diagram.svg]
`,
      'subdir/diagram.svg': '<svg></svg>',
      'subdir/clip.mp4': '',
    },
    assert_bigb: {
      'subdir/paper/question/solution.bigb': `= Solution

\\Image[../../diagram.svg]

\\image[../../diagram.svg]

\\Video[../../clip.mp4]

\\Image[/subdir/diagram.svg]

\\Image[https://example.com/diagram.svg]
`,
    },
  }
)
assert_lib('bigb output: sane quotes to shorthand quotes',
  {
    convert_opts: { split_headers: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Q[in1]

After:

\\Q[in2]
\\Q[in3]

And at last.
`,
    },
    assert_bigb: {
      'index.bigb': `= Toplevel

> in1

After:

> in2
> in3

And at last.
`,
    }
  }
)

// Internals
assert_lib('SqlDbProvider.fetch_header_tree_ids definedAtFileId argument',
  {
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== Toplevel 2

=== Toplevel 3
`,
     'notindex.bigb': `= Notindex

== Notindex 2

=== Notindex 3
`,
    },
    postConvert: async ({ convertOpts, sequelize }) => {
      const file = await sequelize.models.File.findOne({ where: { path: 'index.bigb' }})
      const ids = await convertOpts.db_provider.fetch_header_tree_ids(
        [''],
        {
          definedAtFileId: file.id,
        }
      )
      assert.strictEqual(ids.length, 2)
      assertRows(ids, [
        { idid: 'toplevel-2' },
        { idid: 'toplevel-3' },
      ])
    }
  }
)

// ourbigbook executable tests.
assert_cli(
  'stdin: input from stdin produces output on stdout simple',
  {
    stdin: 'aabb',
    assert_not_exists: [TMP_DIRNAME],
    assert_xpath_stdout: ["//x:div[@class='p' and text()='aabb']"],
  }
)
assert_cli(
  'stdin: input from stdin produces output on stdout when in git repository',
  {
    pre_exec: [['git', ['init']]],
    stdin: 'aabb',
    assert_not_exists: [TMP_DIRNAME],
    assert_xpath_stdout: ["//x:div[@class='p' and text()='aabb']"],
  }
)
assert_cli(
  // Was blowing up on file existence check.
  'stdin: input from stdin with relative link does not blow up',
  {
    stdin: '\\a[asdf]',
    assert_not_exists: [TMP_DIRNAME],
    assert_xpath_stdout: [`//x:a[@href='${ourbigbook.RAW_PREFIX}/asdf']`],
    filesystem: { 'asdf': '' },
  }
)
assert_cli(
  'stdin: input from stdin ignores ourbigbook.liquid.html',
  {
    stdin: 'qwer',
    assert_xpath_stdout: [`//x:div[@class='p' and text()='qwer']`],
    filesystem: {
      'ourbigbook.liquid.html': 'asdf'
    },
  }
)
assert_cli(
  '--view-output fails on stdin conversion',
  {
    args: ['--view-output'],
    stdin: 'qwer',
    assert_exit_status: 1,
    assert_stderr_contains: ['--view-output can only be used on single-file conversions'],
  }
)
assert_cli(
  'input from file and --stdout produces output on stdout',
  {
    args: ['--stdout', 'index.bigb'],
    assert_xpath_stdout: ["//x:div[@class='p' and text()='aabb']"],
    filesystem: { 'index.bigb': '= Notindex\n\naabb\n' },
  }
)
assert_cli(
  'Markdown input file is inferred from its extension and can produce BigB',
  {
    args: ['--stdout', '-O', 'bigb', 'index.md'],
    filesystem: {
      'index.md': '# Input\n\nText with **bold**.\n',
    },
    assert_stdout_contains: ['= Input\n\nText with \\b[bold].\n'],
    assert_bigb: {
      [`${TMP_DIRNAME}/bigb/index.bigb`]: '= Input\n\nText with \\b[bold].\n',
    },
  }
)
assert_cli(
  'directory conversion discovers Markdown and Include resolves Markdown',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Home

\\Include[bigb-page]
\\Include[markdown-page]
`,
      'bigb-page.bigb': '= BigB page\n',
      'markdown-page.md': `# Markdown page

Markdown paragraph.

## Markdown child
`,
      'README.md': '# Repository readme\n',
      'CONTRIBUTING.md': '# Contributing\n',
      'ourbigbook.json': `{
  "ignore": [
    "CONTRIBUTING\\\\.md",
    "README\\\\.md"
  ]
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/markdown-page.html`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/README.html`,
      `${TMP_DIRNAME}/html/CONTRIBUTING.html`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        xpath_header(2, 'bigb-page'),
        xpath_header(2, 'markdown-page'),
      ],
      [`${TMP_DIRNAME}/html/markdown-page.html`]: [
        xpath_header(1, 'markdown-page'),
        xpath_header(2, 'markdown-child'),
      ],
    },
  }
)
for (const macro of ['Image', 'a']) {
for (const target of ['asdf', 'file.txt/child']) {
assert_cli(`missing local file diagnostic: ${macro} ${target}`, {
  args: ['index.bigb'],
  filesystem: {
    'ourbigbook.json': '{}',
    'index.bigb': `= Top\n\n\\${macro}[${target}]\n`,
    'file.txt': 'not a directory',
  },
  assert_exit_status: 1,
  assert_stderr_contains: [
    `error: index.bigb:3:1: link to file that does not exist: "${target}"`,
    /^(?![\s\S]*(?:Error: ENOENT|Error: ENOTDIR|at Object\.lstatSync))[\s\S]*$/,
  ],
})
}
}
assert_cli('Markdown wikilinks: CLI resolves cross-file targets', {
  args: ['.'],
  filesystem: {
    'ourbigbook.json': '{}',
    'index.md': '# Home\n\n[[fundamental theorem of calculus|my text]]\n\n\\Include[fundamental-theorem-of-calculus]\n',
    'fundamental-theorem-of-calculus.md': '# Fundamental theorem of calculus\n',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/index.html`]: [
      '//x:a[contains(@href, "fundamental-theorem-of-calculus") and text()="my text"]',
    ],
  },
})
assert_cli('Markdown constructs: CLI accepts heading and image argument lines', {
  args: ['index.md'],
  filesystem: {
    'ourbigbook.json': '{}',
    'index.md': '# Home\n\n## Child\n{id=renamed}\n\n![](image.svg)\n{description=My **nice** image}\n',
    'image.svg': '<svg/>',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/index.html`]: [
      '//*[@id="renamed"]',
      '//x:img',
      '//x:figcaption//x:b[text()="nice"]',
    ],
  },
})
assert_cli('Markdown macros: CLI includes native articles and validates named arguments', {
  args: ['--embed-includes', '.'],
  filesystem: {
    'ourbigbook.json': '{}',
    'index.md': '# Home\n\nText with \\b[bold]{id=my-bold}.\n\n\\Include[child]\n',
    'child.bigb': '= Child\n\nNative child.\n',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/index.html`]: [
      '//x:b[text()="bold"]',
      xpath_header(2, 'child'),
    ],
  },
})
assert_cli('Markdown macros: examples preserve source and render Markdown recursively', {
  args: ['index.md'],
  filesystem: {
    'ourbigbook.json': '{}',
    'index.md': '# Example\n\n\\OurBigBookExample[[\nHello **world**!\n\n\\Q[Hello world!]\n{description=My nice quote. Markdown [link to example](http://example.com) site.}\n]]\n',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/index.html`]: [
      '//x:pre//x:code[contains(., "Hello **world**!") and contains(., "[link to example](http://example.com)")]',
      '//x:blockquote//x:b[text()="world"]',
      '//x:blockquote//x:a[@href="http://example.com" and text()="link to example"]',
    ],
  },
})
assert_cli(
  'embed Include parses Markdown before inserting it',
  {
    args: ['--embed-includes', 'index.bigb'],
    filesystem: {
      'index.bigb': `= Home

\\Include[markdown-page]
`,
      'markdown-page.md': `# Markdown page

Markdown paragraph.

## Markdown child
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        xpath_header(2, 'markdown-page'),
        xpath_header(3, 'markdown-child'),
        "//x:div[@class='p' and text()='Markdown paragraph.']",
      ],
    },
  }
)
assert_cli(
  'repository README Markdown has no built-in special case',
  {
    args: ['--no-check-db', 'README.md'],
    filesystem: {
      'README.md': '# Repository readme\n',
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/README.html`]: [
        xpath_header(1, 'README'),
      ],
    },
  }
)
assert_cli(
  'Markdown stdin can be selected explicitly',
  {
    args: ['-I', 'markdown', '-O', 'bigb', '--stdout'],
    stdin: '# Hello\n',
    assert_stdout_contains: ['= Hello\n'],
  }
)
assert_cli(
  '-O github-md selects the GitHub Markdown output format',
  {
    args: ['-O', 'github-md', 'index.bigb'],
    filesystem: {
      'index.bigb': '= Input\n\nText with \\b[bold].\n',
    },
    assert_bigb: {
      [`${TMP_DIRNAME}/github-md/index.md`]: '# Input\n\nText with **bold**.\n',
    },
  }
)
assert_cli(
  '-O md produces editable Markdown source',
  {
    args: ['-O', 'md', 'index.bigb'],
    filesystem: { 'index.bigb': '= Input\n' },
    assert_bigb: { [`${TMP_DIRNAME}/md/index.md`]: '# Input\n' },
  }
)
assert_cli('editable Markdown copies assets without raw source copies', {
  args: ['-O', 'md', '.'],
  filesystem: {
    'index.bigb': '= Home\n\n\\Image[images/logo.png]\n',
    'images/logo.png': 'test image',
  },
  assert_bigb: {
    [`${TMP_DIRNAME}/md/index.md`]: '# Home\n\n![](images/logo.png)\n',
    [`${TMP_DIRNAME}/md/images/logo.png`]: 'test image',
  },
  assert_not_exists: [`${TMP_DIRNAME}/md/-/raw/index.bigb`, `${TMP_DIRNAME}/md/index.bigb`],
})
assert_cli(
  '-O markdown is not an output format identifier',
  {
    args: ['-O', 'markdown', 'index.bigb'],
    filesystem: {
      'index.bigb': '= Input\n',
    },
    assert_exit_status: 1,
    assert_stderr_contains: ['unknown output format: markdown'],
  }
)
assert_cli(
  '-O adoc selects the AsciiDoc output format',
  {
    args: ['-O', 'adoc', 'index.bigb'],
    filesystem: {
      'index.bigb': '= Input\n\nText with \\b[bold].\n',
    },
    assert_bigb: {
      [`${TMP_DIRNAME}/adoc/index.adoc`]: '= Input\n:toc: macro\n\nText with *bold*.\n',
    },
  }
)
assert_cli(
  'Markdown cross-file links and included-header TOC entries target Markdown files',
  {
    args: ['-O', 'github-md', '.'],
    filesystem: {
      'index.bigb': `= Home

== Cross references

<h2 not in the index>

\\Include[not-index]
`,
      'not-index.bigb': `= Not the index

== h2 not in the index
`,
    },
    assert_contains: {
      [`${TMP_DIRNAME}/github-md/index.md`]: [
        '- [Not the index](not-index.md)',
        '  - [h2 not in the index](not-index.md#h2-not-in-the-index)',
        '[h2 not in the index](not-index.md#h2-not-in-the-index)',
      ],
    },
  }
)
assert_cli(
  '--view-output fails on directory conversion',
  {
    args: ['--view-output', '.'],
    filesystem: { 'index.bigb': '= Notindex\n\naabb\n' },
    assert_exit_status: 1,
    assert_stderr_contains: ['--view-output can only be used on single-file conversions'],
  }
)
assert_cli(
  'input from file produces an output file',
  {
    args: ['notindex.bigb'],
    pre_exec: [
      { cmd: ['ourbigbook', ['--no-render', '.']], },
    ],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex\n`,
      'ourbigbook.json': '{}\n',
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/notindex.html`]: [xpath_header(1, 'notindex')],
    }
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/340
  'input from a file must start with an h1 header, plaintext leads to error',
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': `aaa\n`,
    },
    assert_exit_status: 1,
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/340
  'input from a file must start with an h1 header, h2 leads to error',
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': `== aaa\n`,
    },
    assert_exit_status: 1,
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/340
  'input from a file cannot be empty',
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': `\n`,
    },
    assert_exit_status: 1,
  }
)
assert_cli(
  'input from stdin does not need to start with a header',
  {
    stdin: 'aabb',
    assert_xpath_stdout: ["//x:div[@class='p' and text()='aabb']"],
  }
)
assert_cli(
  'input from two files produces two output files',
  {
    pre_exec: [
      { cmd: ['ourbigbook', ['--no-render', '.']], },
    ],
    args: ['index.bigb', 'notindex.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex\n`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [xpath_header(1, '')],
      [`${TMP_DIRNAME}/html/notindex.html`]: [xpath_header(1, 'notindex')],
    }
  }
)
assert_cli(
  '--no-render prevents rendering',
  {
    args: ['--no-render', 'index.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel\n`,
    },
    assert_exists: [
      // This would be good to assert, but it then fails the test on PostgreSQL
      //`${TMP_DIRNAME}/db.sqlite3`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/index.html`
    ],
  }
)
assert_cli(
  'db is checked for duplicates by default',
  {
    args: ['--no-render', '.'],
    filesystem: {
      'notindex.bigb': `= Notindex

== Duplicated
`,
      'notindex2.bigb': `= Notindex2

== Duplicated
`,
    },
    assert_exit_status: 1,
  }
)
assert_cli(
  '--check-db-only exits with error status on failure',
  {
    pre_exec: [
      { cmd: ['ourbigbook', ['--no-check-db', '--no-render', '.']], },
    ],
    args: ['--check-db-only'],
    filesystem: {
      'notindex.bigb': `= Notindex

== Duplicated
`,
      'notindex2.bigb': `= Notindex2

== Duplicated
`,
    },
    assert_exit_status: 1,
  }
)
const complex_filesystem = {
  'index.bigb': `= Toplevel

\\x[notindex][link to notindex]

\\x[h2]{full}

\\x[notindex-h2][link to notindex h2]

\\x[has-split-suffix][link to has split suffix]

\\x[toplevel-scope]

\\x[toplevel-scope/toplevel-scope-h2]

\\x[subdir][link to subdir]

\\x[subdir/toplevel-h2][link to subdir toplevel h2]

\\x[subdir/notindex][link to subdir notindex]

\\x[subdir/notindex-h2][link to subdir notindex h2]

\\x[included-by-index][link to included by index]

$$
\\newcommand{\\mycmd}[0]{hello}
$$

\\OurBigBookExample[[
\\Q[A Ourbigbook example!]
]]

\\Include[notindex]
\\Include[included-by-index]
\\Include[toplevel-scope]
\\Include[notindex-splitsuffix]
\\Include[subdir]
\\Include[subdir/notindex]

== h2

$$
\\mycmd
$$

\\Include[included-by-h2-in-index]

== h2 2

\\x[h2]{full}

\\x[h4-3-2-1]{full}

=== h3 2 1

\\x[h4-3-2-1]{full}

== h2 3

\\x[h4-3-2-1]{full}

=== h3 3 1

=== h3 3 2

==== h4 3 2 1

== My toplevel scope
{scope}

=== My toplevel scope child

=== My toplevel scope 2
{scope}

== Has split suffix
{splitSuffix}
`,
  'notindex.bigb': `= Notindex

\\x[toplevel][link to toplevel]

\\x[h2][link to h2]

== notindex h2
`,
  'toplevel-scope.bigb': `= Toplevel scope
{scope}

== Toplevel scope h2

== Nested scope
{scope}

=== Nested scope 2
{scope}
`,
  'included-by-index.bigb': `= Included by index

== Included by index h2
`,
  'included-by-h2-in-index.bigb': `= Included by h2 in index

== Included by h2 in index h2
`,
  'notindex-splitsuffix.bigb': `= Notindex splitsuffix
{splitSuffix=asdf}
`,
  'scss.scss': `body { color: red }`,
  'ourbigbook.json': `{}\n`,
  'subdir/index.bigb': `= Subdir index

\\x[toplevel][link to toplevel]

\\x[h2][link to toplevel subheader]

\\x[has-split-suffix][link to has split suffix]

\\x[notindex][link to subdir notindex]

\\Include[included-by-subdir-index]

== Scope
{scope}

=== h3

\\x[scope][scope/h3 to scope]

\\x[h3][scope/h3 to scope/h3]

== Toplevel h2
`,
  'subdir/notindex.bigb': `= Subdir notindex

== Notindex h2

== Notindex scope
{scope}

=== h3
`,
  'subdir/included-by-subdir-index.bigb': `= Included by subdir index

== Included by subdir index h2
`,
  'subdir/myfile.txt': `Hello world

Goodbye world.
`,
};
assert_cli(
  // Was blowing up during the implementation of
  // https://github.com/ourbigbook/ourbigbook/issues/340
  // because the OurBigBookExample creates a new toplevel parse,
  // but it should not lint startsWithH1Header.
  'OurBigBook Example: does not blow up in CLI file conversion when not starting in header',
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\OurBigBookExample[[aaa]]`
    }
  }
)
assert_cli(
  // This is a big catch-all and should likely be split.
  'input from directory with ourbigbook.json produces several output files',
  {
    args: ['--split-headers', '.'],
    filesystem: complex_filesystem,
    assert_xpath: {
      [`${TMP_DIRNAME}/html/h2-2.html`]: [
        "//x:div[@class='p']//x:a[@href='index.html#h2' and text()='Section \"h2\"']",
        "//x:div[@class='p']//x:a[@href='index.html#h4-3-2-1' and text()='Section \"h4 3 2 1\"']",
      ],
      [`${TMP_DIRNAME}/html/h3-2-1.html`]: [
        // Not a child of the current toplevel either.
        "//x:div[@class='p']//x:a[@href='index.html#h4-3-2-1' and text()='Section \"h4 3 2 1\"']",
      ],
      [`${TMP_DIRNAME}/html/h2-3.html`]: [
        // This one is under the current tree, so it shows fully.
        "//x:div[@class='p']//x:a[@href='index.html#h4-3-2-1' and text()='Section \"h4 3 2 1\"']",
      ],
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        xpath_header(1, 'notindex'),
        "//x:div[@class='p']//x:a[@href='index.html' and text()='link to toplevel']",
        "//x:div[@class='p']//x:a[@href='index.html#h2' and text()='link to h2']",
      ],
      [`${TMP_DIRNAME}/html/has-split-suffix-split.html`]: [
        xpath_header(1, 'has-split-suffix'),
      ],
      // Custom splitSuffix `-asdf` instead of the default `-split`.
      [`${TMP_DIRNAME}/html/index.html`]: [
        xpath_header(1, ''),
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='link to notindex']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='link to notindex h2']",
        "//x:div[@class='p']//x:a[@href='#has-split-suffix' and text()='link to has split suffix']",
        "//x:a[@href='subdir.html' and text()='link to subdir']",
        "//x:a[@href='subdir.html#toplevel-h2' and text()='link to subdir toplevel h2']",
        "//x:a[@href='subdir/notindex.html' and text()='link to subdir notindex']",
        "//x:a[@href='subdir/notindex.html#notindex-h2' and text()='link to subdir notindex h2']",

        // ToC entries of includes point directly to the separate file, not to the plceholder header.
        // e.g. `included-by-index.html` instead of `#included-by-index`.
        "//x:a[@href='included-by-index.html' and text()='link to included by index']",
        "//*[@id='-/toc']//x:a[@href='included-by-index.html' and text()='Included by index']",

        xpath_header(2, 'included-by-index'),
        "//x:blockquote[text()='A Ourbigbook example!']",
        xpath_header_split(2, 'my-toplevel-scope', 'my-toplevel-scope.html', ourbigbook.SPLIT_MARKER_TEXT),
        xpath_header_split(3, 'my-toplevel-scope/my-toplevel-scope-2', 'my-toplevel-scope/my-toplevel-scope-2.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/included-by-index.html`]: [
        // Cross input file header.
        xpath_header_parent(1, 'included-by-index', 'index.html', 'Home'),
      ],
      [`${TMP_DIRNAME}/html/included-by-index-split.html`]: [
        // Cross input file header on split header.
        xpath_header_parent(1, 'included-by-index', 'index.html', 'Home'),
      ],
      [`${TMP_DIRNAME}/html/included-by-h2-in-index.html`]: [
        xpath_header_parent(1, 'included-by-h2-in-index', 'index.html#h2', 'h2'),
      ],
      [`${TMP_DIRNAME}/html/included-by-h2-in-index-split.html`]: [
        xpath_header_parent(1, 'included-by-h2-in-index', 'index.html#h2', 'h2'),
      ],
      [`${TMP_DIRNAME}/html/notindex-splitsuffix-asdf.html`]: [
      ],
      [`${TMP_DIRNAME}/html/split.html`]: [
        // Full links between split header pages have correct numbering.
        "//x:div[@class='p']//x:a[@href='index.html#h2' and text()='Section \"h2\"']",

        // OurBigBookExample renders in split header.
        "//x:blockquote[text()='A Ourbigbook example!']",

        // We have gone back and forth on split vs nosplit here a bit.
        // Related: https://github.com/ourbigbook/ourbigbook/issues/146
        "//*[@id='-/toc']//x:a[@href='index.html#h2' and text()='h2']",
        // ToC entries of includes always point directly to the separate file.
        "//*[@id='-/toc']//x:a[@href='included-by-index.html' and text()='Included by index']",
        // TODO This is more correct with the `1. `. Maybe wait for https://github.com/ourbigbook/ourbigbook/issues/126
        // to make sure we don't have to rewrite everything.
        //"//*[@id='-/toc']//x:a[@href='included-by-index-split.html' and text()='1. Included by index']",
      ],
      [`${TMP_DIRNAME}/html/subdir.html`]: [
        xpath_header(1),
        xpath_header_split(1, '', 'subdir/split.html', ourbigbook.SPLIT_MARKER_TEXT),
        xpath_header(2, 'toplevel-h2'),
        xpath_header_split(2, 'toplevel-h2', 'subdir/toplevel-h2.html', ourbigbook.SPLIT_MARKER_TEXT),
        xpath_header(2, 'scope'),
        xpath_header_split(2, 'scope', 'subdir/scope.html', ourbigbook.SPLIT_MARKER_TEXT),
        xpath_header(3, 'scope/h3'),
        xpath_header_split(3, 'scope/h3', 'subdir/scope/h3.html', ourbigbook.SPLIT_MARKER_TEXT),
        "//x:a[@href='index.html' and text()='link to toplevel']",
        "//x:a[@href='index.html#h2' and text()='link to toplevel subheader']",
        "//x:a[@href='subdir/notindex.html' and text()='link to subdir notindex']",
      ],
      [`${TMP_DIRNAME}/html/subdir/split.html`]: [
        xpath_header(1, ''),
        xpath_header_split(1, '', '../subdir.html', ourbigbook.NOSPLIT_MARKER_TEXT),
        // Check that split suffix works. Should be has-split-suffix-split.html,
        // not has-split-suffix.html.
        "//x:div[@class='p']//x:a[@href='../index.html#has-split-suffix' and text()='link to has split suffix']",
      ],
      [`${TMP_DIRNAME}/html/subdir/scope/h3.html`]: [
        xpath_header(1, 'h3'),
        xpath_header_split(1, 'h3', '../../subdir.html#scope/h3', ourbigbook.NOSPLIT_MARKER_TEXT),
        "//x:div[@class='p']//x:a[@href='../../subdir.html#scope' and text()='scope/h3 to scope']",
        "//x:div[@class='p']//x:a[@href='../../subdir.html#scope/h3' and text()='scope/h3 to scope/h3']",
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex.html`]: [
        xpath_header(1, 'notindex'),
        xpath_header(2, 'notindex-h2'),
        xpath_header_split(2, 'notindex-h2', 'notindex-h2.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex-scope/h3.html`]: [
        xpath_header(1, 'h3'),
        xpath_header_split(1, 'h3', '../notindex.html#notindex-scope/h3', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/subdir/toplevel-h2.html`]: [
        xpath_header(1, 'toplevel-h2'),
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex-h2.html`]: [
        xpath_header(1, 'notindex-h2'),
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex-split.html`]: [
        xpath_header(1, 'notindex'),
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex-h2.html`]: [
        xpath_header(1, 'notindex-h2'),
      ],
      [`${TMP_DIRNAME}/html/my-toplevel-scope.html`]: [
        xpath_header_split(1, 'my-toplevel-scope', 'index.html#my-toplevel-scope', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/my-toplevel-scope/my-toplevel-scope-child.html`]: [
        // https://github.com/ourbigbook/ourbigbook/issues/159
        xpath_header_split(1, 'my-toplevel-scope-child', '../index.html#my-toplevel-scope/my-toplevel-scope-child', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/my-toplevel-scope/my-toplevel-scope-2.html`]: [
        // https://github.com/ourbigbook/ourbigbook/issues/159
        xpath_header_split(1, 'my-toplevel-scope-2', '../index.html#my-toplevel-scope/my-toplevel-scope-2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/toplevel-scope.html`]: [
        xpath_header_split(2, 'nested-scope', 'toplevel-scope/nested-scope.html', ourbigbook.SPLIT_MARKER_TEXT),
        xpath_header_split(3, 'nested-scope/nested-scope-2', 'toplevel-scope/nested-scope/nested-scope-2.html', ourbigbook.SPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/toplevel-scope-split.html`]: [
        xpath_header_split(1, 'toplevel-scope', 'toplevel-scope.html', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/toplevel-scope/toplevel-scope-h2.html`]: [
        xpath_header_split(1, 'toplevel-scope-h2', '../toplevel-scope.html#toplevel-scope-h2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/toplevel-scope/nested-scope.html`]: [
        xpath_header_split(1, 'nested-scope', '../toplevel-scope.html#nested-scope', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],
      [`${TMP_DIRNAME}/html/toplevel-scope/nested-scope/nested-scope-2.html`]: [
        // https://github.com/ourbigbook/ourbigbook/issues/159
        xpath_header_split(1, 'nested-scope-2', '../../toplevel-scope.html#nested-scope/nested-scope-2', ourbigbook.NOSPLIT_MARKER_TEXT),
      ],

      // Non converted paths.
      [`${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss.css`]: [],
      [`${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/ourbigbook.json`]: [],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/split.html`]: [
        // Included header placeholders are removed from split headers.
        xpath_header(1, 'included-by-index'),
        xpath_header(2, 'included-by-index'),
      ],
    },
  }
)
const publish_filesystem = {
  'ourbigbook.json': `{}\n`,
  'index.bigb': `= Toplevel

\\x[notindex][link to notindex]

\\x[notindex-h2][link to notindex h2]

\\Include[notindex]
\\Include[toplevel-scope]
\\Include[subdir]

== h2
`,
  'notindex.bigb': `= Notindex

\\x[toplevel][link to toplevel]

\\x[h2][link to h2]

== notindex h2
`,
  'toplevel-scope.bigb': `= Toplevel scope
{scope}

== Toplevel scope h2
`,
  'subdir/index.bigb': `= Subdir index
`,
  'scss.scss': `body { color: red }`,
  'subdir/myfile.txt': `Hello world

Goodbye world.
`,
};
const publish_pre_exec = [
  ['git', ['init']],
  ['git', ['add', '.']],
  ['git', ['commit', '-m', '0']],
  ['git', ['remote', 'add', 'origin', 'git@github.com:ourbigbook/test.git']],
]
assert_cli(
  'publish: --dry-run --split-headers --publish works',
  {
    args: ['--dry-run', '--split-headers', '--publish', '.'],
    filesystem: publish_filesystem,
    pre_exec: publish_pre_exec,
    assert_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css`,
      // Non-converted files are copied over.
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/scss.css`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/ourbigbook.json`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/subdir/myfile.txt`,

      // Directories listings are generated.
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.DIR_PREFIX}/index.html`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.DIR_PREFIX}/subdir/index.html`,
    ],
    assert_not_exists: [
      // logo.svg is not added when web.linkFromStaticHeaderMetaToWeb is not enabled on ourbigbook.json
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/-/obb/logo.svg`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
        "//x:div[@class='p']//x:a[@href='notindex' and text()='link to notindex']",
        "//x:div[@class='p']//x:a[@href='notindex#notindex-h2' and text()='link to notindex h2']",
        `//x:style[contains(text(),'@import \"${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css\"')]`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/notindex.html`]: [
        xpath_header(1, 'notindex'),
        "//x:div[@class='p']//x:a[@href='.' and text()='link to toplevel']",
        "//x:div[@class='p']//x:a[@href='.#h2' and text()='link to h2']",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/toplevel-scope/toplevel-scope-h2.html`]: [
        `//x:style[contains(text(),'@import \"../${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css\"')]`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/subdir.html`]: [
        `//x:style[contains(text(),'@import \"${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css\"')]`,
      ],
    },
  }
)
assert_cli(
  'publish: --publish-target github-md renders split and nonsplit Markdown',
  {
    args: ['--dry-run', '--publish', '--publish-target', 'github-md', '.'],
    filesystem: {
      ...publish_filesystem,
      'local.png': 'local image',
      'index.bigb': `${publish_filesystem['index.bigb']}
\\x[toplevel-scope/toplevel-scope-h2][link to scoped h2]

\\Image[feature/topics/derivative.png][Derivative]{width=640}

\\Image[local.png][Local]{provider=local}
`,
      'ourbigbook.json': `{
  "media-providers": {
    "github": {
      "default-for": ["image"],
      "remote": "ourbigbook/ourbigbook-media"
    }
  },
  "target": {
    "github-md": {
      "publishRemoteUrl": "git@github.com:ourbigbook/docs-md.git"
    }
  }
}
`,
    },
    pre_exec: publish_pre_exec,
    assert_stdout_contains: [
      'checkout -B master',
      'remote add origin git@github.com:ourbigbook/docs-md.git',
      'push -f origin master:master',
    ],
    assert_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/README.md`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/split.md`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/h2.md`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/notindex.md`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/notindex-split.md`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/notindex-h2.md`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/${ourbigbook.RAW_PREFIX}/local.png`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css`,
    ],
    assert_contains: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/README.md`]: [
        '[link to notindex](notindex.md)',
        '[link to notindex h2](notindex.md#notindex-h2)',
        '<img src="https://raw.githubusercontent.com/ourbigbook/ourbigbook-media/master/feature/topics/derivative.png" alt="Derivative" width="640">',
        '![Local](-/raw/local.png)',
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/notindex.md`]: [
        '[link to toplevel](README.md)',
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/split.md`]: [
        '[link to notindex](notindex-split.md)',
        '[link to notindex h2](notindex-h2.md)',
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/h2.md`]: [
        '[link to scoped h2](toplevel-scope/toplevel-scope-h2.md)',
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/notindex-split.md`]: [
        '[link to h2](h2.md)',
      ],
    },
  }
)
assert_cli(
  'publish: github-md renders HTML-equivalent header metadata',
  {
    args: ['--dry-run', '--publish', '--publish-target', 'github-md', '.'],
    filesystem: {
      'index.bigb': `= Home
{wiki=Home_page}

<Notindex>

\\Include[notindex]

== Tagger
{tag=notindex}
`,
      'notindex.bigb': `= Notindex
{wiki=Notindex_page}

== Child
`,
      'ourbigbook.json': `{
  "target": {
    "github-md": {}
  }
}
`,
    },
    pre_exec: [...publish_pre_exec, ['git', ['checkout', '-b', 'dev']]],
    assert_contains: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/README.md`]: [
        '🏷️ **Tags:** [Notindex](notindex.md)',
        'ⓦ [Wiki](https://en.wikipedia.org/wiki/Home_page)',
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/notindex.md`]: [
        '↑ **Parent:** [Home](README.md)',
        'ⓦ [Wiki](https://en.wikipedia.org/wiki/Notindex_page)',
        '↑ **Parent:** [Notindex](notindex.md)',
        '## 🏷️ Tagged (1)',
        '- [Tagger](README.md#tagger)',
        '## ↑ Ancestors (1)',
        '1. [Home](README.md)',
        '## ← Incoming links (1)',
        '- [Home](README.md)',
      ],
    },
  }
)
const githubMdTestMaxBytes = 1050
const githubMdTestLevels = 12
const githubMdTestTitles = Array.from(
  { length: githubMdTestLevels },
  (_, index) => `Level ${index + 1} ${'title '.repeat(8)}`.trim(),
)
const githubMdTestSource = `= Home

Root body.

\\Include[subdir/notindex]

${githubMdTestTitles.map((title, index) =>
  `${'='.repeat(index + 2)} ${title}\n{id=level-${index + 1}}\n`
).join('\n')}`
const githubMdTestOutputPrefix = `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md`
assert_cli(
  'publish: github-md oversized directory indexes resolve links from the canonical output',
  {
    args: ['--dry-run', '--publish', '--publish-target', 'github-md', '.'],
    filesystem: {
      'index.bigb': '= Home\n\n== Courses\n\n\\Include[exams]\n',
      'exams/index.bigb': `= Exams

\\x[home][Home link]

\\Image[picture.png][Picture]

\\Include[2026]
`,
      'exams/picture.png': 'image',
      'exams/2026/index.bigb': `= 2026
{scope}

${githubMdTestTitles.map((title, index) =>
  `${'='.repeat(index + 2)} ${title}\n{id=level-${index + 1}}\n`
).join('\n')}`,
      'ourbigbook.json': JSON.stringify({
        target: { 'github-md': { githubMarkdownMaxBytes: 1200 } },
      }),
    },
    pre_exec: [...publish_pre_exec, ['git', ['checkout', '-b', 'dev']]],
    assert_contains: {
      [`${githubMdTestOutputPrefix}/exams.md`]: [
        '- [2026](exams/2026.md)',
        '↑ **Parent:** [Courses](courses.md)',
        '[Home link](split.md)',
        '![Picture](-/raw/exams/picture.png)',
      ],
      [`${githubMdTestOutputPrefix}/exams/split.md`]: [
        '- [2026](2026.md)',
        '↑ **Parent:** [Courses](../courses.md)',
        '[Home link](../split.md)',
        '![Picture](../-/raw/exams/picture.png)',
      ],
      [`${githubMdTestOutputPrefix}/exams/2026.md`]: [
        `[${githubMdTestTitles[0]}](2026/level-1.md)`,
        '↑ **Parent:** [Exams](split.md)',
      ],
    },
    assert_not_contains: {
      [`${githubMdTestOutputPrefix}/exams.md`]: [githubMdTestTitles[0]],
    },
    assert_file_max_bytes: {
      [`${githubMdTestOutputPrefix}/exams.md`]: 1200,
    },
  },
)
assert_cli(
  'publish: github-md splits oversized pages and shortens oversized ToCs',
  {
    args: ['--dry-run', '--publish', '--publish-target', 'github-md', '.'],
    filesystem: {
      'index.bigb': githubMdTestSource,
      'subdir/notindex.bigb': '= Notindex\n',
      'ourbigbook.json': `{
  "target": {
    "github-md": {
      "githubMarkdownMaxBytes": ${githubMdTestMaxBytes}
    }
  }
}
`,
    },
    pre_exec: [...publish_pre_exec, ['git', ['checkout', '-b', 'dev']]],
    assert_contains: {
      [`${githubMdTestOutputPrefix}/README.md`]: [
        '[Notindex](subdir/notindex.md)',
        `[${githubMdTestTitles[0]}](level-1.md)`,
      ],
      [`${githubMdTestOutputPrefix}/level-1.md`]: [
        `[${githubMdTestTitles[1]}](level-2.md)`,
      ],
    },
    assert_not_contains: {
      [`${githubMdTestOutputPrefix}/README.md`]: [
        githubMdTestTitles[1],
        'subdir/notindex-split.md',
      ],
      [`${githubMdTestOutputPrefix}/level-1.md`]: [githubMdTestTitles[2]],
    },
    assert_file_max_bytes: Object.fromEntries([
      `${githubMdTestOutputPrefix}/README.md`,
      `${githubMdTestOutputPrefix}/split.md`,
      ...Array.from(
        { length: githubMdTestLevels },
        (_, index) => `${githubMdTestOutputPrefix}/level-${index + 1}.md`,
      ),
    ].map(outputPath => [outputPath, githubMdTestMaxBytes])),
  },
)
assert_cli(
  'publish: github-md warns when one section cannot be split further',
  {
    args: ['--dry-run', '--publish', '--publish-target', 'github-md', '.'],
    filesystem: {
      'index.bigb': `= Home\n\n${'content '.repeat(200)}\n`,
      'ourbigbook.json': `{
  "target": {
    "github-md": {
      "githubMarkdownMaxBytes": ${githubMdTestMaxBytes}
    }
  }
}
`,
    },
    pre_exec: [...publish_pre_exec, ['git', ['checkout', '-b', 'dev']]],
    assert_exists: [
      `${githubMdTestOutputPrefix}/README.md`,
      `${githubMdTestOutputPrefix}/split.md`,
    ],
    assert_stderr_contains: [
      'warning: index.bigb:1:1: Markdown output "README.md"',
      'warning: index.bigb:1:1: Markdown output "split.md"',
    ],
  },
)
assert_cli(
  'publish: --publish-target local works',
  {
    args: ['--dry-run', '--split-headers', '--publish', '--publish-target', 'local', '.'],
    filesystem: publish_filesystem,
    pre_exec: publish_pre_exec,
    assert_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/index.html`]: [
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='link to notindex']",
        "//x:div[@class='p']//x:a[@href='notindex.html#notindex-h2' and text()='link to notindex h2']",
        `//x:style[contains(text(),'@import \"${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css\"')]`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/notindex.html`]: [
        xpath_header(1, 'notindex'),
        "//x:div[@class='p']//x:a[@href='index.html' and text()='link to toplevel']",
        "//x:div[@class='p']//x:a[@href='index.html#h2' and text()='link to h2']",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/toplevel-scope/toplevel-scope-h2.html`]: [
        `//x:style[contains(text(),'@import \"../${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css\"')]`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/subdir.html`]: [
        `//x:style[contains(text(),'@import \"${ourbigbook_nodejs.PUBLISH_ASSET_DIST_PREFIX}/ourbigbook.css\"')]`,
      ],
      // Non-converted files are copied over.
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/${ourbigbook.RAW_PREFIX}/scss.css`]: [],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/${ourbigbook.RAW_PREFIX}/ourbigbook.json`]: [],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/${ourbigbook.RAW_PREFIX}/subdir/myfile.txt`]: [],
    },
  }
)
assert_cli(
  'publish: --publish-target local sets publishTargetIsWebsite to false',
  {
    args: ['--dry-run', '--split-headers', '--publish', '--publish-target', 'local', '.'],
    filesystem: {
      'index.bigb': `= Toplevel
`,
  'ourbigbook.json': `{}\n`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
</head>
<body>
{% unless publishTargetIsWebsite %}<div id="dut"></div>{% endunless %}
</body>
</html>
` ,
},
    pre_exec: publish_pre_exec,
    assert_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/local/index.html`]: [
        "//x:div[@id='dut']",
      ],
    },
  }
)
assert_cli(
  'publish: publishTargetIsWebsite is true without --publish-target local',
  {
    args: ['--dry-run', '--split-headers', '--publish'],
    filesystem: {
      'index.bigb': `= Toplevel
`,
  'ourbigbook.json': `{}\n`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
</head>
<body>
{% if publishTargetIsWebsite %}<div id="dut"></div>{% endif %}
</body>
</html>
` ,
},
    pre_exec: publish_pre_exec,
    assert_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
        "//x:div[@id='dut']",
      ],
    },
  }
)
assert_cli(
  'json: web.linkFromStaticHeaderMetaToWeb = true with publish',
  {
    args: ['--dry-run', '--split-headers', '--publish', '.'],
    filesystem: {
      'ourbigbook.json': `{
  "web": {
    "linkFromStaticHeaderMetaToWeb": true,
    "username": "myusername"
  }
}
`,
      'index.bigb': `= Toplevel

== h2
{scope}

=== h2 2
`,
    },
    pre_exec: publish_pre_exec,
    assert_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/-/obb/logo.svg`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
        "//x:div[contains(@class, \"h \")]//x:img[@class='logo' and @src='-/obb/logo.svg']",
        "//x:div[contains(@class, \"h \")]//x:a[@href='https://ourbigbook.com/myusername' and text()=' OurBigBook.com']",
        "//x:div[@class='h' and @id='h2']//x:a[@href='https://ourbigbook.com/myusername/h2' and text()=' OurBigBook.com']",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/h2/h2-2.html`]: [
        "//x:div[contains(@class, \"h \") and @id='h2-2']//x:img[@class='logo' and @src='../-/obb/logo.svg']",
        "//x:div[contains(@class, \"h \") and @id='h2-2']//x:a[@href='https://ourbigbook.com/myusername/h2/h2-2' and text()=' OurBigBook.com']",
      ],
    },
  }
)
assert_cli(
  'json: web.host changes web.linkFromStaticHeaderMetaToWeb host',
  {
    args: ['.'],
    filesystem: {
      'ourbigbook.json': `{
  "web": {
    "linkFromStaticHeaderMetaToWeb": true,
    "host": "asdf.com",
    "username": "myusername"
  }
}
`,
      'index.bigb': `= Toplevel
`,
    },
    pre_exec: publish_pre_exec,
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:div[contains(@class, \"h \")]//x:a[@href='https://asdf.com/myusername' and text()=' asdf.com']",
      ],
    },
  }
)
assert_cli(
  'json: web.hostCapitalized takes precedence over web.host with web.linkFromStaticHeaderMetaToWeb',
  {
    args: ['.'],
    filesystem: {
      'ourbigbook.json': `{
  "web": {
    "linkFromStaticHeaderMetaToWeb": true,
    "host": "asdf.com",
    "hostCapitalized": "AsDf.com",
    "username": "myusername"
  }
}
`,
      'index.bigb': `= Toplevel
`,
    },
    pre_exec: publish_pre_exec,
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:div[contains(@class, \"h \")]//x:a[@href='https://asdf.com/myusername' and text()=' AsDf.com']",
      ],
    },
  }
)
assert_cli(
  'json: web.linkFromStaticHeaderMetaToWeb = true without publish',
  {
    args: ['--split-headers', '.'],
    filesystem: {
      'ourbigbook.json': `{
  "web": {
    "linkFromStaticHeaderMetaToWeb": true,
    "username": "myusername"
  }
}
`,
      'index.bigb': `= Toplevel

== h2
{scope}

=== h2 2
`,
    },
    pre_exec: publish_pre_exec,
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        `//x:div[contains(@class, "h ")]//x:img[@class='logo' and @src='${ourbigbook_nodejs.LOGO_PATH}']`,
        "//x:div[contains(@class, \"h \")]//x:a[@href='https://ourbigbook.com/myusername' and text()=' OurBigBook.com']",
        `//x:div[@class='h' and @id='h2']//x:img[@class='logo' and @src='${ourbigbook_nodejs.LOGO_PATH}']`,
        "//x:div[@class='h' and @id='h2']//x:a[@href='https://ourbigbook.com/myusername/h2' and text()=' OurBigBook.com']",
      ],
      [`${TMP_DIRNAME}/html/h2/h2-2.html`]: [
        `//x:div[contains(@class, "h ") and @id='h2-2']//x:img[@class='logo' and @src='${ourbigbook_nodejs.LOGO_PATH}']`,
        "//x:div[contains(@class, \"h \") and @id='h2-2']//x:a[@href='https://ourbigbook.com/myusername/h2/h2-2' and text()=' OurBigBook.com']",
      ],
    },
  }
)
assert_cli(
  'convert subdirectory only with ourbigbook.json',
  {
    args: ['subdir'],
    pre_exec: [['ourbigbook', ['--no-render', '.']]],
    filesystem: {
      'ourbigbook.json': `{}\n`,
      'index.bigb': `= Toplevel

\\Include[subdir]
\\Include[subdir/notindex]
`,
      'subdir/index.bigb': `= Subdir index\n`,
      'subdir/notindex.bigb': `= Subdir notindex\n`,
      // A Sass file.
      'subdir/scss.scss': `body { color: red }\n`,
      // A random non-ourbigbook file.
      'subdir/xml.xml': `<?xml version='1.0'?><a/>\n`,
    },
    // Place out next to ourbigbook.json which should be the toplevel.
    assert_exists: [
      TMP_DIRNAME,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/scss.css`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/xml.xml`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/subdir/${TMP_DIRNAME}`,
      `${TMP_DIRNAME}/html/xml.xml`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss.css`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss.css`,
      `${TMP_DIRNAME}/html/index.html`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/subdir.html`]: [xpath_header(1)],
      [`${TMP_DIRNAME}/html/subdir/notindex.html`]: [xpath_header(1, 'notindex')],
    }
  }
)
assert_cli(
  'convert a subdirectory file only with ourbigbook.json',
  {
    args: ['subdir/notindex.bigb'],
    pre_exec: [['ourbigbook', ['--no-render', '.']]],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
\\Include[subdir/notindex]
`,
      'subdir/index.bigb': `= Subdir index\n`,
      'subdir/notindex.bigb': `= Subdir notindex\n`,
      'ourbigbook.json': `{}\n`,
    },
    // Place out next to ourbigbook.json which should be the toplevel.
    assert_exists: [TMP_DIRNAME],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/subdir/${TMP_DIRNAME}`,
      `${TMP_DIRNAME}/html/index.html`,
      `${TMP_DIRNAME}/html/subdir.html`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/subdir/notindex.html`]: [xpath_header(1, 'notindex')],
    },
  }
)
assert_cli(
  'convert with --outdir',
  {
    args: ['--outdir', 'my_outdir', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
\\Include[subdir/notindex]
`,
      'subdir/index.bigb': `= Subdir index`,
      'subdir/notindex.bigb': `= Subdir notindex`,
      'ourbigbook.json': `{}\n`,
    },
    assert_exists: [
      `my_outdir/${ourbigbook.RAW_PREFIX}`,
      `my_outdir/${ourbigbook.RAW_PREFIX}/ourbigbook.json`,
    ],
    assert_not_exists: [
      TMP_DIRNAME,
      'index.html',
      'subdir.html',
      'subdir/notindex.html',
    ],
    assert_xpath: {
      'my_outdir/index.html': [xpath_header(1, '')],
      'my_outdir/subdir.html': [xpath_header(1, '')],
      'my_outdir/subdir/notindex.html': [xpath_header(1, 'notindex')],
    }
  }
)
assert_cli(
  'ourbigbook.tex does not blow up',
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel\n\n$$\\mycmd$$\n`,
      'ourbigbook.tex': `\\newcommand{\\mycmd}[0]{hello}`,
    },
  }
)
assert_cli(
  'synonym to outdir generates correct redirct with outdir',
  {
    args: ['--outdir', 'asdf', '--split-headers', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

== h2

= My h2 synonym
{c}
{synonym}
`,
    },
    assert_xpath: {
      'asdf/my-h2-synonym.html': [
        "//x:script[text()=\"location='index.html#h2'\"]",
      ],
    }
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/114
  'synonym to outdir generates correct redirct without outdir',
  {
    args: ['--split-headers', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== h2

= My h2 synonym
{c}
{synonym}
`,
      'notindex.bigb': `= Notindex

== Notindex h2

= My notindex h2 synonym
{synonym}
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/my-h2-synonym.html`]: [
        "//x:script[text()=\"location='index.html#h2'\"]",
      ],
      [`${TMP_DIRNAME}/html/my-notindex-h2-synonym.html`]: [
        "//x:script[text()=\"location='notindex.html#notindex-h2'\"]",
      ],
    }
  }
)
assert_cli(
  '--generate min followed by conversion does not blow up',
  {
    args: ['.'],
    pre_exec: [
      ['ourbigbook', ['--generate', 'min']],
    ],
  }
)
assert_cli(
  '--generate min followed by publish does not blow up',
  {
    args: ['--publish', '--dry-run'],
    pre_exec: [
      ['ourbigbook', ['--generate', 'min']],
    ].concat(MAKE_GIT_REPO_PRE_EXEC),
  }
)
assert_cli(
  '--generate min in subdir does not alter toplevel',
  {
    args: ['.'],
    filesystem: {
      'ourbigbook.json': `{}`
    },
    cwd: 'subdir',
    pre_exec: [
      ['ourbigbook', ['--generate', 'min']],
    ],
    assert_exists: [
      'subdir/index.bigb',
    ],
    assert_not_exists: [
      'index.bigb',
    ],
  }
)
assert_cli(
  '--generate default followed by conversion does not blow up',
  {
    args: ['.'],
    pre_exec: [
      ['ourbigbook', ['--generate', 'default']],
      ['git', ['init']],
      ['git', ['add', '.']],
      ['git', ['commit', '-m', '0']],
    ],
  }
)
assert_cli(
  '--generate subdir followed by conversion does not blow up',
  {
    args: ['docs'],
    pre_exec: [
      ['ourbigbook', ['--generate', 'subdir']],
    ],
  }
)
assert_cli(
  '--generate min followed by publish conversion does not blow up',
  {
    args: ['--dry-run', '--publish'],
    pre_exec: [
      ['ourbigbook', ['--generate', 'min']],
    ].concat(MAKE_GIT_REPO_PRE_EXEC),
  }
)
assert_cli(
  '--generate default followed by publish conversion does not blow up',
  {
    args: ['--dry-run', '--publish'],
    pre_exec: [
      ['ourbigbook', ['--generate', 'default']],
    ].concat(MAKE_GIT_REPO_PRE_EXEC),
  }
)
assert_cli(
  '--generate subdir followed by publish conversion does not blow up', {
    args: ['--dry-run', '--publish', 'docs'],
    pre_exec: [
      ['ourbigbook', ['--generate', 'subdir']],
    ].concat(MAKE_GIT_REPO_PRE_EXEC),
  }
)
assert_cli(
  '--embed-resources actually embeds resources',
  {
    args: ['--embed-resources', '.'],
    filesystem: {
      'index.bigb': `= Toplevel
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        // The start of a minified CSS rule from ourbigbook.scss.
        "//x:style[contains(text(),'.ourbigbook{')]",
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        // The way that we import other sheets.
        "//x:style[contains(text(),'@import ')]",
      ],
    }
  }
)
assert_cli(
  'include with --embed-includes does not blow up filesAreIncluded',
  {
    args: ['--embed-includes', 'index.bigb'],
    pre_exec: [['ourbigbook', ['--no-render', '.']]],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Notindex h2
`,
    },
  }
)
assert_cli(
  'reference to subdir with --embed-includes',
  {
    args: ['--embed-includes', 'index.bigb'],
    pre_exec: [['ourbigbook', ['--no-render', '.']]],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
`,
      'subdir/index.bigb': `= Subdir

== h2
`,
    },
  }
)

// executable cwd tests
assert_cli(
  "cwd outside project directory given by ourbigbook.json",
  {
    args: ['myproject'],
    filesystem: {
      'myproject/index.bigb': `= Toplevel

\\x[not-index]

\\x[subdir]

\\Include[not-index]

\\Include[subdir]

\\Include[subdir/notindex]
`,
      'myproject/not-index.bigb': `= not index
`,
      'myproject/scss.scss': `body { color: red }`,
      'myproject/ourbigbook.json': `{}
`,
      'myproject/subdir/index.bigb': `= Subdir
`,
      'myproject/subdir/notindex.bigb': `= Subdir Notindex
`,
    },
    assert_exists: [
      `myproject/${TMP_DIRNAME}/html`,
      `myproject/${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss.css`,
      `myproject/${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/ourbigbook.json`,
    ],
    assert_xpath: {
      [`myproject/${TMP_DIRNAME}/html/index.html`]: [
          xpath_header(1, ''),
      ],
      [`myproject/${TMP_DIRNAME}/html/subdir.html`]: [
          xpath_header(1, ''),
      ]
    }
  }
)
assert_cli(
  "if there is no ourbigbook.json and the input is not under cwd then the project dir is the input dir",
  {
    args: [path.join('..', 'myproject')],
    cwd: 'notmyproject',
    filesystem: {
      'myproject/index.bigb': `= Toplevel

\\x[not-index]

\\x[subdir]

\\Include[not-index]

\\Include[subdir]

\\Include[subdir/notindex]
`,
      'myproject/not-index.bigb': `= not index
`,
      'myproject/scss.scss': `body { color: red }`,
      'myproject/subdir/index.bigb': `= Subdir
`,
      'myproject/subdir/notindex.bigb': `= Subdir Notindex
`,
    },
    assert_exists: [
      `myproject/${TMP_DIRNAME}`,
      `myproject/${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss.css`,
    ],
    assert_xpath: {
      [`myproject/${TMP_DIRNAME}/html/index.html`]: [
          xpath_header(1, ''),
      ],
      [`myproject/${TMP_DIRNAME}/html/subdir.html`]: [
          xpath_header(1, ''),
      ]
    }
  }
)

assert_cli(
  'template: root_relpath and root_path in ourbigbook.liquid.html work',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[subdir/subdir2/notindex]

== h2
`,
      'notindex.bigb': `= Notindex

== Notindex h2
{scope}

=== h3
`,
      'subdir/subdir2/notindex.bigb': `= Notindex
`,
      'ourbigbook.json': `{}
`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
</head>
<body>
<a id="root-relpath" href="{{ root_relpath }}">Root relpath</a>
<a id="root-page" href="{{ root_page }}">Root page</a>
<a id="raw-relpath" href="{{ raw_relpath }}">Raw relpath</a>
<a id="out-ext" href="output{{ out_ext }}">Output extension</a>
{{ post_body }}
</body>
</html>
`
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:a[@id='root-relpath' and @href='']",
        "//x:a[@id='root-page' and @href='']",
        "//x:a[@id='out-ext' and @href='output.html']",
      ],
      [`${TMP_DIRNAME}/html/split.html`]: [
        "//x:a[@id='root-relpath' and @href='']",
        "//x:a[@id='root-page' and @href='index.html']",
      ],
      [`${TMP_DIRNAME}/html/h2.html`]: [
        "//x:a[@id='root-relpath' and @href='']",
        "//x:a[@id='root-page' and @href='index.html']",
      ],
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        "//x:a[@id='root-relpath' and @href='']",
        "//x:a[@id='root-page' and @href='index.html']",
      ],
      [`${TMP_DIRNAME}/html/notindex-split.html`]: [
        "//x:a[@id='root-relpath' and @href='']",
        "//x:a[@id='root-page' and @href='index.html']",
      ],
      [`${TMP_DIRNAME}/html/notindex-h2.html`]: [
        "//x:a[@id='root-relpath' and @href='']",
        "//x:a[@id='root-page' and @href='index.html']",
      ],
      [`${TMP_DIRNAME}/html/notindex-h2/h3.html`]: [
        "//x:a[@id='root-relpath' and @href='../']",
        "//x:a[@id='root-page' and @href='../index.html']",
      ],
      [`${TMP_DIRNAME}/html/subdir/subdir2/notindex.html`]: [
        "//x:a[@id='root-relpath' and @href='../../']",
        "//x:a[@id='root-page' and @href='../../index.html']",
      ],
      [`${TMP_DIRNAME}/html/${DIR_PREFIX}/subdir/subdir2/index.html`]: [
        "//x:a[@id='root-relpath' and @href='../../../../']",
        "//x:a[@id='root-page' and @href='../../../../index.html']",
        `//x:a[@id='raw-relpath' and @href='../../../../${RAW_PREFIX}']`,
      ],
    }
  }
)
assert_cli(
  'template: light/dark theme Liquid toggle variable',
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': '= Toplevel\n',
      'ourbigbook.liquid.html': `<!doctype html>
<html>
<head><style>{{ style }}</style></head>
<body>{{ body }}<footer>{{ theme_toggle }}</footer>{{ post_body }}</body>
</html>
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:footer/x:button[@type='button' and contains(@class, 'ourbigbook-theme-toggle')]/x:span[contains(concat(' ', normalize-space(@class), ' '), ' fas ') and contains(@class, 'fa-solid-900') and contains(@class, 'ourbigbook-theme-toggle-icon')]",
        "//x:footer/x:button/x:span[contains(@class, 'ourbigbook-theme-toggle-label') and text()='Dark theme']",
      ],
    },
  }
)
assert_cli(
  'template: built-in template includes light/dark theme toggle in footer',
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': '= Toplevel\n',
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:footer/x:button[contains(@class, 'ourbigbook-theme-toggle')]",
      ],
    },
  }
)
assert_cli(
  'template: is_index_article',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[subdir]

== h2
`,
      'notindex.bigb': `= Notindex

== Notindex h2
{scope}

=== h3
`,
      'subdir/index.bigb': `= Subdir

== h2
`,
      'ourbigbook.json': `{}
`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
</head>
<body>
{% if is_index_article %}<div id="is-index-article"></div>{% endif %}
</body>
</html>
`
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:div[@id='is-index-article']",
      ],
      [`${TMP_DIRNAME}/html/split.html`]: [
        "//x:div[@id='is-index-article']",
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/h2.html`]: [
        "//x:div[@id='is-index-article']",
      ],
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        "//x:div[@id='is-index-article']",
      ],
      [`${TMP_DIRNAME}/html/notindex-split.html`]: [
        "//x:div[@id='is-index-article']",
      ],
      [`${TMP_DIRNAME}/html/notindex-h2.html`]: [
        "//x:div[@id='is-index-article']",
      ],
      [`${TMP_DIRNAME}/html/notindex-h2/h3.html`]: [
        "//x:div[@id='is-index-article']",
      ],
      [`${TMP_DIRNAME}/html/subdir.html`]: [
        "//x:div[@id='is-index-article']",
      ],
      [`${TMP_DIRNAME}/html/subdir/h2.html`]: [
        "//x:div[@id='is-index-article']",
      ],
    },
  }
)
assert_cli(
  'template: root_relpath and root_page work from subdirs',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir/notindex]
`,
      'subdir/notindex.bigb': `= Notindex
`,
      'ourbigbook.json': `{}
`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
</head>
<body>
<a id="root-relpath" href="{{ root_relpath }}">Root relpath</a>
<a id="root-page" href="{{ root_page }}">Root page</a>
</body>
</html>
`
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/subdir/notindex.html`]: [
        "//x:a[@id='root-relpath' and @href='../']",
        "//x:a[@id='root-page' and @href='../index.html']",
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex-split.html`]: [
        "//x:a[@id='root-relpath' and @href='../']",
        "//x:a[@id='root-page' and @href='../index.html']",
      ],
    }
  }
)
assert_cli(
  'template: toplevelId',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[subdir/notindex]
`,
      'subdir/notindex.bigb': `= Notindex\n`,
      'notindex.bigb': `= Notindex\n`,
      'notbigb.txt': `asdf`,
      'subdir/notbigb.txt': `asdf`,
      'ourbigbook.json': `{}
`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
</head>
<body>
<a id="dut" href="{{ toplevel_id }}">Root relpath</a>
</body>
</html>
`
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:a[@id='dut' and @href='']",
      ],
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        "//x:a[@id='dut' and @href='notindex']",
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex-split.html`]: [
        "//x:a[@id='dut' and @href='subdir/notindex']",
      ],
      [`${TMP_DIRNAME}/html/-/file/notbigb.txt.html`]: [
        "//x:a[@id='dut' and @href='-/file/notbigb.txt']",
      ],
      [`${TMP_DIRNAME}/html/-/file/subdir/notbigb.txt.html`]: [
        "//x:a[@id='dut' and @href='-/file/subdir/notbigb.txt']",
      ],
      [`${TMP_DIRNAME}/html/-/dir/index.html`]: [
        "//x:a[@id='dut' and @href='-/dir']",
      ],
      [`${TMP_DIRNAME}/html/-/dir/subdir/index.html`]: [
        "//x:a[@id='dut' and @href='-/dir/subdir']",
      ],
    }
  }
)
assert_cli(
  'template: varaible expansion escapes special HTML characters',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

== Escape \\< "
`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
<title>{{ title }}</title>
</head>
<body>
</body>
</html>
`
    },
    assert_contains: {
      [`${TMP_DIRNAME}/html/escape.html`]: [
        // TODO " should be escaped as well.
        // https://github.com/ourbigbook/ourbigbook/issues/375
        '<title>Escape &lt; "</title>',
      ],
    }
  }
)
assert_cli(
  'template: title does not contain HTML tags',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

== \`asdf\` $qw^{er}$
`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
<title>{{ title }}</title>
</head>
<body>
</body>
</html>
`
    },
    assert_contains: {
      [`${TMP_DIRNAME}/html/asdf-qw-er.html`]: [
        // There was some argument to having the actual source here: "`asdf` $qw^{er}$"
        // But it clearly feels like too heavy especially in the following cases:
        // * macros without shorthand: "The \b[bold] text"
        // * <>: "The <dog> is on the <table>"
        '<title>asdf qw^{er}</title>',
      ],
    }
  }
)
assert_cli(
  'template: a custom template can be selected from ourbigbook.json',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir/notindex]
`,
      'subdir/notindex.bigb': `= Notindex
`,
      'ourbigbook.json': `{
  "template": "custom.liquid.html"
}
`,
      'custom.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
</head>
<body>
<p>asdf</p>
</body>
</html>
`
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/subdir/notindex.html`]: [
        "//x:p[text()='asdf']",
      ],
    }
  }
)
assert_cli(
  'template: null ignores template file',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel

asdf
`,
      'ourbigbook.json': `{
  "template": null
}
`,
      'ourbigbook.liquid.html': `asdf`
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:div[@class='p' and text()='asdf']",
      ],
    }
  }
)
assert_cli(
  'template: server_path',
  {
    args: ['--dry-run', '--publish', '.'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel

== My h2

== My scope
{scope}

=== In scope
`,
      'ourbigbook.json': `{}`,
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
<title>{{ server_path }}</title>
</head>
<body>
</body>
</html>
`,
      'subdir/subdir2/myfile.txt': `My content\n`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
        "//x:title[not(text())]",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/my-h2.html`]: [
        "//x:title[text()='/my-h2']",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/my-scope/in-scope.html`]: [
        "//x:title[text()='/my-scope/in-scope']",
      ],
      // Auto-generated _file
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${FILE_PREFIX}/subdir/subdir2/myfile.txt.html`]: [
        `//x:title[text()='/${FILE_PREFIX}/subdir/subdir2/myfile.txt']`,
      ],
      // Auto-generated _dir
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${DIR_PREFIX}/subdir/subdir2/index.html`]: [
        `//x:title[text()='/${DIR_PREFIX}/subdir/subdir2']`,
      ],
    }
  }
)
assert_cli(
  'template: image',
  {
    args: ['--dry-run', '--publish', '.'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel

\\Image[local/image.png]

\\Image[local/image-2.png]

\\Include[notindex]
\\Include[no-image-on-h1]
\\Include[subdir]

== H2

\\Image[local/image-h2.png]

=== No image

== Provider

\\Image[my/image.png]
{provider=github}
`,
      'notindex.bigb': `= Notindex

\\Image[http://example.com/image.png]
`,
      'no-image-on-h1.bigb': `= No image on h1

== No image on h1 h2 without image

== No image on h1 h2

\\Image[local/image.png]
`,
      'subdir/index.bigb': `= Subdir

\\Image[relative.png]

\\Include[notindex]
`,
      'subdir/notindex.bigb': `= Notindex

\\Image[relative.png]
`,
      'ourbigbook.json': `{
  "media-providers": {
    "github": {
      "remote": "my-username/my-repo"
    }
  },
  "publishRootUrl": "https://docs.ourbigbook.com"
}
`,
      'local/image.png': 'a',
      'local/image-2.png': 'a',
      'local/image-h2.png': 'a',
      'subdir/relative.png': 'a',
      'ourbigbook.liquid.html': `<!doctype html>
<html lang=en>
<head>
<meta charset=utf-8>
<title>{% if image %}{{ image }}{% endif %}</title>
</head>
<body>
</body>
</html>
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
        `//x:title[text()='https://docs.ourbigbook.com/${RAW_PREFIX}/local/image.png']`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/h2.html`]: [
        `//x:title[text()='https://docs.ourbigbook.com/${RAW_PREFIX}/local/image-h2.png']`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/notindex.html`]: [
        "//x:title[text()='http://example.com/image.png']",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/no-image.html`]: [
        "//x:title[not(text())]",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/no-image-on-h1.html`]: [
        // One could argue to leave this empty, or to add the image on split. But lazy now.
        `//x:title[text()='https://docs.ourbigbook.com/${RAW_PREFIX}/local/image.png']`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/no-image-on-h1-split.html`]: [
        "//x:title[not(text())]",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/no-image-on-h1-h2-without-image.html`]: [
        "//x:title[not(text())]",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/no-image-on-h1-h2.html`]: [
        `//x:title[text()='https://docs.ourbigbook.com/${RAW_PREFIX}/local/image.png']`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/provider.html`]: [
        `//x:title[text()='https://raw.githubusercontent.com/my-username/my-repo/master/my/image.png']`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/subdir.html`]: [
        `//x:title[text()='https://docs.ourbigbook.com/${RAW_PREFIX}/subdir/relative.png']`,
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/subdir/notindex.html`]: [
        `//x:title[text()='https://docs.ourbigbook.com/${RAW_PREFIX}/subdir/relative.png']`,
      ],
    }
  }
)

for (const cached of [false, true]) {
assert_cli(
  `duplicate tags from multiple incoming child and parent links are rejected, cached=${cached}`,
  {
    args: ['.'],
    pre_exec: cached ? [['ourbigbook', ['--no-check-db', '.']]] : [],
    assert_stdout_contains: cached ? [
      'extract_ids: index.bigb (skipped by timestamp)',
      'extract_ids: notindex.bigb (skipped by timestamp)',
    ] : [],
    filesystem: {
      'index.bigb': `= Toplevel

\\x[notindex]{child}

\\x[notindex]{child}

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\x[toplevel]{parent}

\\x[toplevel]{parent}
`,
      'ourbigbook.json': `{ "enableArg": { "x": {
  "child": true,
  "parent": true
} } }`,
    },
    assert_exit_status: 1,
    assert_stderr_contains: ['duplicate tag'],
  }
)
}
assert_cli(
  'ourbigbook.json: outputOutOfTree=true',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== h2
`,
      'notindex.bigb': `= Notindex

== Notindex h2
`,
      'ourbigbook.json': `{
  "outputOutOfTree": true
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/index.html`,
      `${TMP_DIRNAME}/html/split.html`,
      `${TMP_DIRNAME}/html/h2.html`,
      `${TMP_DIRNAME}/html/notindex.html`,
      `${TMP_DIRNAME}/html/notindex-h2.html`,
    ],
    assert_exists_sqlite: [
      `${TMP_DIRNAME}/db.sqlite3`,
    ],
    assert_not_exists: [
      'index.html',
      'split.html',
      'h2.html',
      'notindex.html',
      'notindex-h2.html',
      `${TMP_DIRNAME}/html/${TMP_DIRNAME}`,
    ]
  }
)
assert_cli(
  'ourbigbook.json: outputOutOfTree=false',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== h2
`,
      'notindex.bigb': `= Notindex

== Notindex h2
`,
      'ourbigbook.json': `{
  "outputOutOfTree": false
}
`,
    },
    assert_exists: [
      'index.html',
      'split.html',
      'h2.html',
      'notindex.html',
      'notindex-h2.html',
    ],
    assert_exists_sqlite: [
      `${TMP_DIRNAME}/db.sqlite3`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/index.html`,
      `${TMP_DIRNAME}/split.html`,
      `${TMP_DIRNAME}/h2.html`,
      `${TMP_DIRNAME}/notindex.html`,
      `${TMP_DIRNAME}/notindex-h2.html`,
      `${TMP_DIRNAME}/html/${TMP_DIRNAME}`,
    ]
  }
)
assert_cli(
  'IDs are removed from the database after you removed them from the source file and convert the file',
  {
    args: ['notindex.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== h2
`,
      'notindex.bigb': `= Notindex
`,
    },
    pre_exec: [
      ['ourbigbook', ['.']],
      // Remove h2 from index.bigb
      {
        filesystem_update: {
          'index.bigb': `= Toplevel

\\Include[notindex]
`,
        }
      },
      ['ourbigbook', ['index.bigb']],
      // Add h2 to notindex.bigb
      {
        filesystem_update: {
          'notindex.bigb': `= Notindex

== h2
`,
        }
      },
    ],
  }
)
assert_cli(
  'IDs are removed from the database after you removed them from the source file and convert the directory',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== h2
`,
    },
    pre_exec: [
      ['ourbigbook', ['.']],
      // Remove h2 from notindex.bigb
      {
        filesystem_update: {
          'notindex.bigb': `= Toplevel
`,
        }
      },
      ['ourbigbook', ['.']],
      // Add h2 to index..bigb
      {
        filesystem_update: {
          'index.bigb': `= Toplevel

\\Include[notindex]

== h2
`,
        }
      },
    ],
  }
)
assert_cli(
  'IDs are removed from the database after you delete the source file they were present in and convert the directory',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== h2
`,
    },
    pre_exec: [
      ['ourbigbook', ['.']],
      {
        filesystem_update: {
          'index.bigb': `= Toplevel

== h2
`,
          'notindex.bigb': null,
        }
      },
    ],
  }
)
assert_cli(
  'when invoking with a single file timestamps are automatically ignored and render is forced',
  {
    args: ['notindex.bigb'],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        `//x:a[@href='index.html#h2' and text()='h2 hacked']`,
      ],
    },
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== h2
`,
      'notindex.bigb': `= Notindex

\\x[h2]
`,
    },
    pre_exec: [
      ['ourbigbook', ['.']],
      {
        filesystem_update: {
          'index.bigb': `= Toplevel

\\Include[notindex]

== h2 hacked
{id=h2}
`,
        }
      },
      ['ourbigbook', ['index.bigb']],
    ],
  }
)

assert_cli(
  // Related: https://github.com/ourbigbook/ourbigbook/issues/340
  "toplevel index file without a header produces output to index.html",
  {
    args: ['index.bigb'],
    filesystem: {
      'index.bigb': `asdf\n`,
      'ourbigbook.json': `{ "lint": { "startsWithH1Header": false } }\n`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:div[@class='p' and text()='asdf']",
      ],
    },
  }
)
assert_cli('cross file ancestors work on single file conversions at toplevel',
  {
    // After we pre-convert everything, we convert just one file to ensure that the ancestors are coming
    // purely from the database, and not from a cache shared across several input files.
    args: ['notindex3.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\Include[notindex2]
`,
      'notindex2.bigb': `= Notindex 2

\\Include[notindex3]
`,
      'notindex3.bigb': `= Notindex 2
`
    },
    pre_exec: [
      // First we pre-convert everything.
      ['ourbigbook', ['.']],
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
      ],
      [`${TMP_DIRNAME}/html/notindex2.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='1']`,
      ],
      [`${TMP_DIRNAME}/html/notindex3.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex2.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='1']`,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='2']`,
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']`,
      ],
    },
  }
)
assert_cli('cross file ancestors work on single file conversions in subdir',
  {
    // After we pre-convert everything, we convert just one file to ensure that the ancestors are coming
    // purely from the database, and not from a cache shared across several input files.
    args: ['subdir/notindex3.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir]
`,
      'subdir/index.bigb': `= Toplevel

\\Include[notindex]
`,
      'subdir/notindex.bigb': `= Notindex

\\Include[notindex2]
`,
      'subdir/notindex2.bigb': `= Notindex 2

\\Include[notindex3]
`,
      'subdir/notindex3.bigb': `= Notindex 2
`
    },
    pre_exec: [
      // First we pre-convert everything.
      ['ourbigbook', ['.']],
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/subdir.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='index.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='../subdir.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex2.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='../subdir.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='1']`,
      ],
      [`${TMP_DIRNAME}/html/subdir/notindex3.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex2.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='0']`,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='notindex.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='1']`,
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']//x:a[@href='../subdir.html' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='2']`,
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        `//x:ol[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='ancestors']`,
      ],
    },
  }
)
assert_cli(
  // See also corresponding lib: test.
  'incoming links: internal link incoming links and other children with magic',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[subdir/notindex]

== Dog

== Dogs

== Cat
`,
      'notindex.bigb': `= Notindex

== To dog

<dog>

== To dogs

<dogs>
`,
      'subdir/notindex.bigb': `= Notindex

<cats>

== To dog

<dog>

== To dogs

<dogs>

== Cat
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/dog.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dog']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='subdir/notindex.html#to-dog']`,
      ],
      [`${TMP_DIRNAME}/html/dogs.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dogs']`,
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='subdir/notindex.html#to-dogs']`,
      ],
      [`${TMP_DIRNAME}/html/subdir/cat.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html']`,
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/dog.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dogs']`,
      ],
      [`${TMP_DIRNAME}/html/dogs.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='notindex.html#to-dog']`,
      ],
      [`${TMP_DIRNAME}/html/cat.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']`,
      ],
    },
  }
)

// JSON
// ourbigbook.json
assert_cli('ourbigbook.json redirects',
  {
    args: ['.'],
    filesystem: {
      'ourbigbook.json': `{
  "redirects": [
    ["from", "tourl"],
    ["from2", "https://tourl.com"]
  ]
}
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/from.html`]: [
        "//x:script[text()=\"location='tourl.html'\"]",
      ],
      [`${TMP_DIRNAME}/html/from2.html`]: [
        // .html not added because it is an absolute URL.
        "//x:script[text()=\"location='https://tourl.com'\"]",
      ],
    },
  }
)

assert_cli('toplevel scope gets removed on table of contents of included headers',
  {
    args: ['--split-headers', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
{scope}

== Notindex h2
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//*[@id='-/toc']//x:a[@href='notindex.html' and text()='Notindex']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#notindex-h2' and text()='Notindex h2']",
      ],
      [`${TMP_DIRNAME}/html/split.html`]: [
        "//*[@id='-/toc']//x:a[@href='notindex.html' and text()='Notindex']",
        "//*[@id='-/toc']//x:a[@href='notindex.html#notindex-h2' and text()='Notindex h2']",
      ],
    },
  },
)
assert_cli('id conflict with id on another file simple',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= index

== notindex h2
`,
      'notindex.bigb': `= notindex

== notindex h2
`,
    },
    assert_exit_status: 1,
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/241
  'fixing a header parent bug on a file in the include chain does not blow up afterwards',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

= h2
{parent=notindex}

= h3
{parent=notindex}

= h4
{parent=h2}
`,
    },
    pre_exec: [
      {
        cmd: ['ourbigbook', ['.']],
        status: 1,
      },
      {
        filesystem_update: {
          'notindex.bigb': `= Notindex

= h2
{parent=notindex}

= h3
{parent=notindex}

= h4
{parent=h3}
`,
        }
      },
    ],
  }
)
assert_cli(
  // This is a bit annoying to test from _lib because ourbigbook CLI
  // has to pass several variables for it to work.
  'link: media-provider github local path with outputOutOfTree',
  {
    args: ['myproj'],
    filesystem: {
      'myproj/index.bigb': `= Toplevel

\\Image[myimg.png]{provider=github}
`,
      'myproj/ourbigbook.json': `{
  "media-providers": {
    "github": {
      "path": "../myproj-media",
      "remote": "cirosantilli/myproj-media"
    }
  }
}
`,
      'myproj-media/myimg.png': 'a',
    },
    assert_xpath: {
      [`myproj/${TMP_DIRNAME}/html/index.html`]: [
        // Two .. to get out from under _out/html, and one from the media-providers ../myproj-media.
        "//x:a[@href='../../../myproj-media/myimg.png']//x:img[@src='../../../myproj-media/myimg.png']",
      ],
    },
  }
)
assert_cli(
  // This is a bit annoying to test from _lib because ourbigbook CLI
  // has to pass several variables for it to work.
  'link: media-provider github local path with outputOutOfTree=false',
  {
    args: ['myproj'],
    filesystem: {
      'myproj/index.bigb': `= Toplevel

\\Image[myimg.png]{provider=github}
`,
      'myproj/ourbigbook.json': `{
  "media-providers": {
    "github": {
      "path": "../myproj-media",
      "remote": "cirosantilli/myproj-media"
    }
  },
  "outputOutOfTree": false
}
`,
      'myproj-media/myimg.png': 'a',
    },
    assert_xpath: {
      'myproj/index.html': [
        "//x:a[@href='../myproj-media/myimg.png']//x:img[@src='../myproj-media/myimg.png']",
      ],
    },
  }
)
assert_cli(
  'link: media-provider github local path is not used when publishing',
  {
    args: ['--dry-run', '--publish'],
    cwd: 'myproj',
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'myproj/index.bigb': `= Toplevel

\\Image[myimg.png]{provider=github}
`,
      'myproj/ourbigbook.json': `{
  "media-providers": {
    "github": {
      "path": "../myproj-media",
      "remote": "cirosantilli/myproj-media"
    }
  }
}
`,
      'myproj-media/myimg.png': 'a',
    },
    assert_xpath: {
      [`myproj/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
        "//x:a[@href='https://raw.githubusercontent.com/cirosantilli/myproj-media/master/myimg.png']//x:img[@src='https://raw.githubusercontent.com/cirosantilli/myproj-media/master/myimg.png']",
      ],
    },
  }
)
it('media providers: names and types are independent, with backwards-compatible defaults', () => {
  const providers = ourbigbook.convertInitOptions({ ourbigbook_json: { 'media-providers': {
    'media-repo': { type: 'local', path: '../media' },
    github: { type: 'local', path: '../other-media' },
    pictures: { type: 'github', remote: 'user/media' },
  } } }).ourbigbook_json['media-providers']
  assert.strictEqual(providers.local.type, 'local')
  assert.strictEqual(providers.local.path, '')
  assert.strictEqual(providers.youtube.type, 'youtube')
  assert.strictEqual(providers.github.type, 'local')
  assert.strictEqual(providers['media-repo'].type, 'local')
  assert.strictEqual(providers.pictures.type, 'github')
  for (const config of [{ custom: {} }, { custom: { type: 'typo' } }]) {
    assert.throws(() => ourbigbook.convertInitOptions({ ourbigbook_json: { 'media-providers': config } }), /unknown media provider type/)
  }
})

assert_lib('media providers: named github defaults and title settings belong to the provider', {
  stdin: '\\Image[my_picture.png]\n\n\\Video[movie.mp4]\n',
  convert_opts: {
    ourbigbook_json: { 'media-providers': {
      pictures: { type: 'github', remote: 'user/pictures', 'default-for': ['all'], 'title-from-src': true },
    } },
  },
  assert_xpath_stdout: [
    "//x:img[@src='https://raw.githubusercontent.com/user/pictures/master/my_picture.png']",
    "//x:video[@src='https://raw.githubusercontent.com/user/pictures/master/movie.mp4']",
    "//x:figcaption/x:div[@class='title' and text()='my picture.']",
  ],
})

for (const mode of ['html', 'html-used', 'html-external-used', 'parallel', 'parallel-used', 'publish', 'publish-used', 'web']) {
  const publish = mode.startsWith('publish')
  const usedOnly = mode.endsWith('-used')
  const web = mode === 'web'
  const committed = publish || web
  const firstPath = committed || mode === 'html-external-used' ? '../media-one' : '_media'
  const output = `wiki/${TMP_DIRNAME}/${publish ? `publish/${TMP_DIRNAME}/github-pages` : web ? `publish/${TMP_DIRNAME}/web` : 'html'}`
  const solution = 'subdir/paper/question/solution'
  const mediaOne = `wiki/${firstPath}`
  const relative = target => path.relative(`${output}/subdir/paper/question`, target)
  // A built-in name can also explicitly select a different implementation.
  const pictureProvider = mode.startsWith('parallel') ? 'github' : 'media-repo'
  const config = { 'media-providers': {
    [pictureProvider]: { type: 'local', path: firstPath, usedMediaOnly: usedOnly || web },
    clips: { type: 'local', path: '../media-two', 'default-for': ['video'] },
  } }
  assert_cli(`media providers: multiple local roots and ordinary source files, ${mode}`, {
    args: publish ? ['--publish', '--dry-run', '--jobs', '2'] : web
      ? ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer']
      : ['.', '--split-headers', '--jobs', mode.startsWith('parallel') ? '2' : '1'],
    cwd: 'wiki',
    timeout: 20000,
    filesystem: {
      'wiki/ourbigbook.json': JSON.stringify(config),
      'wiki/index.bigb': '= Home\n\n\\Include[subdir/paper]\n',
      'wiki/subdir/paper.bigb': `= Paper\n{scope}\n\n== Question\n{scope}\n\n=== Solution\n\n\\Image[own.svg]{title=Own}\n\n\\Image[plot.svg]{provider=${pictureProvider}}{title=Plot}\n\nInline \\image[/root.svg]{provider=${pictureProvider}}.\n\n\\Video[movie.mp4]\n`,
      'wiki/subdir/own.svg': '<svg>own</svg>',
      [`${mediaOne}/subdir/plot.svg`]: '<svg>plot</svg>',
      [`${mediaOne}/root.svg`]: '<svg>root</svg>',
      [`${mediaOne}/only/shared/one.txt`]: 'one',
      [`${mediaOne}/invalid.bigb`]: '\\UnknownMacro',
      'media-two/subdir/movie.mp4': 'video',
      'media-two/only/shared/two.txt': 'two',
    },
    pre_exec: committed ? [
      ...['../media-one', '../media-two'].flatMap(dir => [
        ['git', ['-C', dir, 'init', '-b', 'main']],
        ['git', ['-C', dir, 'add', '.']],
        ['git', ['-C', dir, 'commit', '-m', 'media']],
        ['git', ['-C', dir, 'remote', 'add', 'origin', `git@github.com:ourbigbook/${path.basename(dir)}.git`]],
      ]),
      ...MAKE_GIT_REPO_PRE_EXEC,
      { filesystem_update: {
        'media-one/root.svg': '<svg>uncommitted</svg>',
        'media-two/uncommitted.svg': '<svg/>',
      } },
    ] : [],
    assert_xpath: web ? {} : {
      [`${output}/${solution}.html`]: [
        "//x:img[@src='../../../-/raw/subdir/own.svg']",
        `//x:img[@src='${publish ? '../../../subdir/plot.svg' : relative(`${mediaOne}/subdir/plot.svg`)}']`,
        `//x:video[@src='${publish ? '../../../subdir/movie.mp4' : relative('media-two/subdir/movie.mp4')}']`,
        `//x:figcaption/x:a[@href='../../../-/file/subdir/plot.svg${publish ? '' : '.html'}']`,
      ],
      [`${output}/-/dir/only/shared/index.html`]: [
        ...(!usedOnly ? ["//x:a[contains(@href, 'one.txt')]"] : []), "//x:a[contains(@href, 'two.txt')]",
      ],
      [`${output}/-/file/subdir/plot.svg.html`]: [
        "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[contains(@href, 'solution')]",
      ],
    },
    assert_contains: web ? {
      [`${output}/${solution}.bigb`]: [
        '\\Image[../../own.svg]', '\\Image[/subdir/plot.svg]', '{provider=local}', '\\image[/root.svg]', '\\Video[/subdir/movie.mp4]',
      ],
    } : {
      [`${output}/-/raw/root.svg`]: ['<svg>root</svg>'],
      [`${output}/-/raw/only/shared/two.txt`]: ['two'],
      ...(publish ? { [`${output}/root.svg`]: ['<svg>root</svg>'], [`${output}/subdir/movie.mp4`]: ['video'] } : {}),
    },
    assert_stdout_contains: web ? ['subdir/plot.svg', 'only/shared/two.txt'] : [],
    assert_stdout_not_contains: web ? ['uncommitted.svg', 'only/shared/one.txt', 'invalid.bigb'] : [],
    assert_not_exists: web ? [] : [`${output}/invalid.html`, `${output}/-/dir/_media/index.html`,
      ...(usedOnly ? [`${output}/only/shared/one.txt`, `${output}/invalid.bigb`, `${output}/-/raw/only/shared/one.txt`, `${output}/-/file/invalid.bigb.html`] : [])],
    assert_not_contains: usedOnly ? { [`${output}/-/dir/only/shared/index.html`]: ['one.txt'] } : {},
  })
}

for (const mode of ['html', 'web']) {
  for (const collision of ['same file', 'file over directory']) {
    assert_cli(`media providers: reject collisions between providers, ${mode}, ${collision}`, {
      args: mode === 'web' ? ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer'] : ['.'],
      filesystem: {
        'ourbigbook.json': JSON.stringify({ 'media-providers': {
          first: { type: 'local', path: '_first' }, second: { type: 'local', path: '_second' },
        } }),
        'index.bigb': '= Home\n',
        '_first/collision': 'first',
        [collision === 'same file' ? '_second/collision' : '_second/collision/child.txt']: 'second',
      },
      assert_exit_status: 1,
      assert_stderr_contains: ['local media providers collide: collision'],
      assert_stdout_not_contains: ['web_upload: 0:', 'web_unlist_upload:'],
    })
  }
}

assert_cli('link: local media repository resolves from nested sources and skips reserved directories', {
  args: ['.'],
  filesystem: {
    'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '-/media' } } }),
    'index.bigb': '= Home\n\n\\Include[subdir/paper]\n',
    'subdir/paper.bigb': '= Paper\n\n\\Image[diagram.svg]\n',
    '-/media/diagram.svg': '<svg/>',
    '-/media/invalid.bigb': '\\UnknownMacro',
    'subdir/-/invalid.bigb': '\\UnknownMacro',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/subdir/paper.html`]: ["//x:img[@src='../../../-/media/diagram.svg']"],
  },
  assert_not_exists: [`${TMP_DIRNAME}/html/-/media/invalid.html`, `${TMP_DIRNAME}/html/subdir/-/invalid.html`],
})
const relativeLocalMediaFilesystem = {
  'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '-/media' } } }),
  'index.bigb': '= Home\n\n\\Include[subdir/paper]\n',
  'subdir/paper.bigb': '= Paper\n{scope}\n\n== Question\n{scope}\n\n=== Solution\n\n\\Image[figure.svg]\n\n\\Image[/figure.svg]\n\n\\Image[../shared.svg]\n\n\\Image[subdir/legacy.svg]\n\n\\Image[figure \\[1\\].svg]\n\n\\Video[video.mp4]\n',
  '-/media/figure.svg': '<svg>root</svg>',
  '-/media/shared.svg': '<svg>shared</svg>',
  '-/media/subdir/figure.svg': '<svg>relative</svg>',
  '-/media/subdir/legacy.svg': '<svg>legacy</svg>',
  '-/media/subdir/figure [1].svg': '<svg>escaped</svg>',
  '-/media/subdir/video.mp4': 'video',
}
for (const providerPath of ['_media', '../external-media']) {
  for (const jobs of [1, 2]) {
    assert_cli(`file: local provider merges listings and previews at root, path=${providerPath}, jobs=${jobs}`, {
      args: ['.', '--jobs', String(jobs), '--split-headers'],
      cwd: 'wiki',
      timeout: 20000,
      filesystem: {
        'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: providerPath } } }),
        'wiki/index.bigb': '= Home\n\n\\Include[subdir/chapter]\n\n== authored.png\n{file}\n\nAuthored description.\n',
        'wiki/subdir/chapter.bigb': '= Chapter\n\n\\Image[figure.png]\n',
        [`wiki/${providerPath}/subdir/figure.png`]: 'image',
        [`wiki/${providerPath}/authored.png`]: 'image',
        [`wiki/${providerPath}/only/media/movie.mp4`]: 'video',
        [`wiki/${providerPath}/invalid.bigb`]: '\\UnknownMacro',
        [`wiki/${providerPath}/.git/config`]: 'not a repository',
      },
      assert_xpath: {
        [`wiki/${TMP_DIRNAME}/html/-/dir/subdir/index.html`]: [
          "//x:a[@href='../../../-/file/subdir/figure.png.html']",
          "//x:a[contains(@href, 'chapter.bigb.html')]",
        ],
        [`wiki/${TMP_DIRNAME}/html/-/dir/index.html`]: ["//x:a[@href='only/index.html']"],
        [`wiki/${TMP_DIRNAME}/html/-/dir/only/media/index.html`]: ["//x:a[contains(@href, 'movie.mp4.html')]"],
        [`wiki/${TMP_DIRNAME}/html/-/file/subdir/figure.png.html`]: [
          "//x:img[contains(@src, 'subdir/figure.png')]",
          "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../../subdir/chapter.html']",
        ],
        [`wiki/${TMP_DIRNAME}/html/-/file/authored.png.html`]: ["//x:div[@class='p' and contains(., 'Authored description.') ]"],
        [`wiki/${TMP_DIRNAME}/html/-/file/only/media/movie.mp4.html`]: ["//x:video"],
      },
      assert_contains: {
        [`wiki/${TMP_DIRNAME}/html/-/raw/subdir/figure.png`]: ['image'],
        [`wiki/${TMP_DIRNAME}/html/-/file/invalid.bigb.html`]: ['UnknownMacro'],
      },
      assert_not_exists: [
        `wiki/${TMP_DIRNAME}/html/invalid.html`,
        `wiki/${TMP_DIRNAME}/html/-/file/.git/config.html`,
        `wiki/${TMP_DIRNAME}/html/-/dir/_media/index.html`,
      ],
    })
  }
}

assert_cli('file: local provider additions refresh shared directory listings incrementally', {
  args: ['.', '--jobs', '1'],
  timeout: 15000,
  filesystem: {
    'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '_media' } } }),
    'index.bigb': '= Home\n',
    'subdir/notes.txt': 'notes',
    '_media/subdir/old.png': 'old',
  },
  pre_exec: [
    ['ourbigbook', ['.', '--jobs', '1']],
    { filesystem_update: { '_media/subdir/new.png': 'new' } },
  ],
  assert_xpath: {
    [`${TMP_DIRNAME}/html/-/dir/subdir/index.html`]: ["//x:a[contains(@href, 'new.png.html')]"],
    [`${TMP_DIRNAME}/html/-/file/subdir/new.png.html`]: ["//x:img"],
  },
})

assert_cli('file: local provider preserves standalone authored pages on incremental builds without splitting', {
  args: ['.', '--jobs', '1'],
  timeout: 15000,
  filesystem: {
    'ourbigbook.json': JSON.stringify({
      'media-providers': { local: { path: '_media' } },
    }),
    'index.bigb': '= Home\n\n== plot.png\n{file}\n{toplevel}\n\nAuthored description.\n',
    '_media/plot.png': 'image',
  },
  pre_exec: [['ourbigbook', ['.', '--jobs', '1']]],
  assert_xpath: {
    [`${TMP_DIRNAME}/html/-/file/plot.png.html`]: ["//x:div[@class='p' and contains(., 'Authored description.')]"],
  },
})

assert_cli('file: local provider honors its gitignore and does not convert Markdown', {
  args: ['.', '--jobs', '1'],
  filesystem: {
    'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '_media' } } }),
    'index.bigb': '= Home\n',
    '_media/.gitignore': 'ignored.png\n',
    '_media/ignored.png': 'ignored',
    '_media/notes.md': '# Media notes\n\n\\UnknownMacro\n',
  },
  pre_exec: [['git', ['-C', '_media', 'init']]],
  assert_contains: { [`${TMP_DIRNAME}/html/-/file/notes.md.html`]: ['UnknownMacro'] },
  assert_not_exists: [
    `${TMP_DIRNAME}/html/-/file/ignored.png.html`,
    `${TMP_DIRNAME}/html/-/file/.gitignore.html`,
    `${TMP_DIRNAME}/html/notes.html`,
  ],
})

assert_cli('file: used local media takes precedence over gitignored source copies', {
  args: ['.'],
  cwd: 'wiki',
  filesystem: {
    'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../media', usedMediaOnly: true } } }),
    'wiki/.gitignore': 'café.txt\nimages/\nclips\n',
    'wiki/index.bigb': '= Home\n\n\\a[café.txt]\n\n\\a[images/notes.txt]\n\n\\a[clips/notes.txt]\n',
    'wiki/café.txt': 'ignored copy',
    'wiki/images/notes.txt': 'ignored copy',
    'wiki/images/private.txt': 'ignored sibling',
    'wiki/clips': 'ignored file at media directory path',
    'media/café.txt': 'provider copy',
    'media/images/notes.txt': 'provider notes',
    'media/clips/notes.txt': 'provider clip notes',
  },
  pre_exec: [['git', ['init']]],
  assert_contains: {
    [`wiki/${TMP_DIRNAME}/html/-/raw/café.txt`]: ['provider copy'],
    [`wiki/${TMP_DIRNAME}/html/-/file/images/notes.txt.html`]: ['provider notes'],
    [`wiki/${TMP_DIRNAME}/html/-/dir/clips/index.html`]: ['notes.txt'],
    [`wiki/${TMP_DIRNAME}/html/-/dir/images/index.html`]: ['notes.txt'],
  },
  assert_not_contains: { [`wiki/${TMP_DIRNAME}/html/-/dir/images/index.html`]: ['private.txt'] },
})

assert_cli('link: local media provider supports file-relative paths across scoped includes', {
  args: ['.', '--embed-includes'],
  filesystem: relativeLocalMediaFilesystem,
  assert_xpath: {
    [`${TMP_DIRNAME}/html/subdir/paper.html`]: [
      "//x:img[@src='../../../-/media/subdir/figure.svg']",
      "//x:img[@src='../../../-/media/figure.svg']",
      "//x:img[@src='../../../-/media/shared.svg']",
      "//x:img[@src='../../../-/media/subdir/legacy.svg']",
      "//x:img[@src='../../../-/media/subdir/figure%20%5B1%5D.svg']",
      "//x:video[@src='../../../-/media/subdir/video.mp4']",
    ],
    [`${TMP_DIRNAME}/html/index.html`]: ["//x:img[@src='../../-/media/subdir/figure.svg']"],
  },
})
describe('persistent media checkouts', function () {
  this.timeout(30000)
  for (const layout of ['external', 'ignored', 'submodule']) {
    it(`reuses and refreshes ${layout} media across Web, HTML and Markdown publishes`, function () {
      const base = path.join(testdir, `persistent-media-${layout}`)
      const root = path.join(base, 'wiki')
      let media = layout === 'ignored' ? path.join(root, '_media') : path.join(base, 'media files')
      fs.mkdirSync(root, { recursive: true })
      fs.mkdirSync(media, { recursive: true })
      const git = (cwd, args) => child_process.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
      const commit = (cwd, message) => {
        git(cwd, ['add', '.'])
        git(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', message])
        return git(cwd, ['rev-parse', 'HEAD'])
      }
      git(media, ['init', '-b', 'main'])
      fs.writeFileSync(path.join(media, 'diagram.svg'), '<svg>first</svg>')
      fs.writeFileSync(path.join(media, 'obsolete.svg'), '<svg>obsolete</svg>')
      const first = commit(media, 'First media')
      git(media, ['remote', 'add', 'origin', 'git@github.com:ourbigbook/media.git'])
      git(root, ['init'])
      if (layout === 'submodule') {
        git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', media, '_media'])
        media = path.join(root, '_media')
        git(media, ['remote', 'set-url', 'origin', 'git@github.com:ourbigbook/media.git'])
      }
      fs.writeFileSync(path.join(root, '.gitignore'), '_out/\n' + (layout === 'ignored' ? '_media/\n' : ''))
      fs.writeFileSync(path.join(root, 'ourbigbook.json'), JSON.stringify({
        'media-providers': { local: { path: path.relative(root, media) } },
        target: { 'github-md': { publishRemoteUrl: 'git@github.com:ourbigbook/docs-md.git' } },
      }))
      fs.writeFileSync(path.join(root, 'index.bigb'), '= Home\n\n\\Image[diagram.svg]\n')
      commit(root, 'Source')
      git(root, ['remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki.git'])
      const run = target => {
        const args = target === 'web'
          ? ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer']
          : ['--publish', '--dry-run', '--publish-target', target]
        const result = child_process.spawnSync(process.execPath, [path.join(__dirname, 'ourbigbook'), ...args, '-j', '1'],
          { cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } })
        assert.strictEqual(result.status, 0, result.stdout + result.stderr)
        assert(!/ourbigbook-(publish|web)-media-/.test(result.stdout), result.stdout)
        return result.stdout
      }
      const checkout = path.join(root, TMP_DIRNAME, 'publish')
      const snapshot = layout === 'external'
        ? path.join(root, TMP_DIRNAME, 'media', path.relative(path.parse(media).root, media))
        : path.join(checkout, '_media')
      const initial = run('web')
      assert(initial.includes(`git clone --no-checkout -- ${root} ${checkout}`), initial)
      assert.strictEqual(fs.readFileSync(path.join(snapshot, 'diagram.svg'), 'utf8'), '<svg>first</svg>')
      fs.writeFileSync(path.join(snapshot, '.git', 'reuse-proof'), 'keep this Git checkout')
      fs.writeFileSync(path.join(snapshot, 'diagram.svg'), 'dirty cached file')
      fs.writeFileSync(path.join(snapshot, 'untracked.svg'), 'dirty cached file')
      fs.writeFileSync(path.join(media, 'diagram.svg'), '<svg>second</svg>')
      fs.unlinkSync(path.join(media, 'obsolete.svg'))
      const second = commit(media, 'Second media')
      fs.writeFileSync(path.join(media, 'diagram.svg'), 'dirty source file')
      const html = run('github-pages')
      assert(!html.includes('git clone '), html)
      assert(!fs.existsSync(path.join(snapshot, 'untracked.svg')))
      const expected = layout === 'submodule' ? '<svg>first</svg>' : '<svg>second</svg>'
      assert.strictEqual(fs.readFileSync(path.join(checkout, TMP_DIRNAME, 'github-pages/diagram.svg'), 'utf8'), expected)
      if (layout === 'submodule') commit(root, 'Advance media pin')
      const markdown = run('github-md')
      assert(!markdown.includes('git clone '), markdown)
      assert.strictEqual(git(snapshot, ['rev-parse', 'HEAD']), second)
      assert.strictEqual(fs.readFileSync(path.join(checkout, TMP_DIRNAME, 'github-md/diagram.svg'), 'utf8'), '<svg>second</svg>')
      assert(!fs.existsSync(path.join(snapshot, 'obsolete.svg')))
      // Returning to an older local HEAD must refresh the cache too. Submodules
      // keep the superproject's pin even when its working submodule moves back.
      git(media, ['checkout', '--force', '--detach', first])
      const again = run('web')
      assert(!again.includes('git clone '), again)
      assert.strictEqual(git(snapshot, ['rev-parse', 'HEAD']), layout === 'submodule' ? second : first)
      assert.strictEqual(fs.readFileSync(path.join(snapshot, '.git', 'reuse-proof'), 'utf8'), 'keep this Git checkout')
    })
  }
})

for (const publishTarget of ['github-pages', 'github-md']) {
for (const usedOnly of [false, true]) {
const output = `wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/${publishTarget}`
assert_cli(`publish: local media repository is pushed and merged into output (${publishTarget}, usedOnly=${usedOnly})`, {
  args: ['--dry-run', '--publish', '--publish-target', publishTarget,
    '--jobs', '1'],
  cwd: 'wiki',
  timeout: 15000,
  filesystem: {
    'wiki/ourbigbook.json': JSON.stringify({
      ...(publishTarget === 'github-md'
        ? { target: { 'github-md': { 'media-providers': { local: { usedMediaOnly: usedOnly } } } } }
        : {}),
      'media-providers': { local: { path: '../wiki-media', usedMediaOnly: publishTarget === 'github-md' ? !usedOnly : usedOnly } },
    }),
    'wiki/index.bigb': '= Home\n\n\\Include[subdir/paper]\n\n\\Include[markdown]\n\n== metadata.txt\n{file}\n\nAuthored metadata.\n\n``\n\\Video[unused/big.mp4]\n``\n',
    'wiki/markdown.md': '# Markdown\n\n![](markdown.svg)\n',
    'wiki-media/markdown.svg': '<svg>Markdown image</svg>',
    'wiki-media/metadata.txt': 'explicit file page',
    'wiki/subdir/paper.bigb': '= Paper\n\n\\Image[diagram.svg]\n\n\\Image[subdir/other.svg]\n\n\\Image[relative.svg]\n\n\\Video[clip.mp4]\n\n\\a[notes.txt]\n',
    'wiki-media/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"/>',
    'wiki-media/subdir/other.svg': '<svg>other</svg>',
    'wiki-media/subdir/relative.svg': '<svg>relative</svg>',
    'wiki-media/subdir/clip.mp4': 'used video',
    'wiki-media/subdir/notes.txt': 'linked notes',
    'wiki-media/subdir/unused.mp4': 'unused video alongside used files',
    'wiki-media/unused/big.mp4': 'unused large video',
    'wiki-media/.gitignore': '*.html\n',
  },
  pre_exec: [
    ['git', ['-C', '../wiki-media', 'init', '-b', 'main']],
    ['git', ['-C', '../wiki-media', 'add', '.']],
    ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
    ['git', ['-C', '../wiki-media', 'remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki-media.git']],
    { filesystem_update: { 'wiki-media/diagram.svg': 'uncommitted change', 'wiki-media/untracked.svg': '<svg/>' } },
    ...MAKE_GIT_REPO_PRE_EXEC,
    ['git', ['checkout', '-b', 'dev']],
  ],
  assert_stdout_contains: ['push origin HEAD:refs/heads/main'],
  assert_xpath: publishTarget === 'github-pages' ? {
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/subdir/paper.html`]: [
      "//x:img[@src='../diagram.svg' and @width='120' and @height='80']",
      "//x:img[@src='../subdir/other.svg']",
      "//x:img[@src='../subdir/relative.svg']",
    ],
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/-/file/diagram.svg.html`]: [
      "//x:img[@width='120' and @height='80']",
    ],
  } : {},
  assert_contains: {
    [`${output}/markdown.svg`]: ['Markdown image'],
    [`${output}/metadata.txt`]: ['explicit file page'],
    [`${output}/subdir/clip.mp4`]: ['used video'],
    [`${output}/subdir/notes.txt`]: ['linked notes'],
    ...(!usedOnly ? {
      [`${output}/unused/big.mp4`]: ['unused large video'],
      [`${output}/subdir/unused.mp4`]: ['unused video alongside used files'],
    } : {}),
    ...(publishTarget === 'github-pages' ? {
      [`${output}/-/raw/subdir/clip.mp4`]: ['used video'],
      [`${output}/-/file/subdir/notes.txt.html`]: ['linked notes'],
    } : {}),
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/${publishTarget}/diagram.svg`]: ['<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"/>'],
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/${publishTarget}/subdir/other.svg`]: ['<svg>other</svg>'],
    ...(publishTarget === 'github-md' ? {
      [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/subdir/paper.md`]: ['../diagram.svg', 'other.svg', 'relative.svg'],
    } : {}),
  },
  assert_not_exists: [`${output}/untracked.svg`, ...(usedOnly ? [
    `${output}/unused`, `${output}/subdir/unused.mp4`,
    `${output}/-/raw/unused`, `${output}/-/raw/subdir/unused.mp4`,
    `${output}/-/file/unused`, `${output}/-/file/subdir/unused.mp4.html`,
    `${output}/-/dir/unused`,
  ] : [])],
  assert_not_contains: usedOnly && publishTarget === 'github-pages' ? {
    [`${output}/-/dir/subdir/index.html`]: ['unused.mp4'],
  } : {},
})
}
}
for (const publish of [false, true]) {
  const output = `wiki/${TMP_DIRNAME}/${publish ? `publish/${TMP_DIRNAME}/github-pages` : 'html'}`
  // Deeper than the test process's cwd: relative('../..', ...) must not
  // resolve these virtual output paths against the real filesystem root.
  const extraScopes = Array.from({ length: process.cwd().split(path.sep).length + 10 }, (_, i) => `s${i}`)
  const solution = `exam/2017/paper/3/b/${extraScopes.join('/')}/solution.html`
  const scopedHeaders = extraScopes.map((scope, i) => `= ${scope}\n{parent=${i ? extraScopes[i - 1] : 'b'}}\n{scope}\n\n`).join('')
  const imagePath = 'exam/2017/band.png'
  const videoPath = 'exam/2017/band.mp4'
  const relative = target => path.posix.join(path.relative(path.dirname(`${output}/${solution}`), output), path.relative(output, target))
  const mediaRoot = publish ? output : 'wiki-media'
  const imageHref = relative(`${mediaRoot}/${imagePath}`)
  const videoHref = relative(`${mediaRoot}/${videoPath}`)
  const fileHref = relative(`${output}/-/raw/exam/2017/notes.txt`)
  assert_cli(`link: local media and file paths in deeply scoped split pages, publish=${publish}`, {
    args: publish ? ['--dry-run', '--publish'] : ['.', '--split-headers'],
    cwd: 'wiki',
    timeout: 15000,
    filesystem: {
      'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../wiki-media' } } }),
      'wiki/index.bigb': '= Home\n\n\\Include[exam]\n',
      'wiki/exam/index.bigb': '= Exam\n\n\\Include[2017/paper]\n',
      'wiki/exam/2017/paper.bigb': '= Paper\n{scope}\n\n\\Image[band.png]\n\n= 3\n{parent=Paper}\n{scope}\n\n= b\n{parent=3}\n{scope}\n\n' + scopedHeaders + `= Solution\n{parent=${extraScopes.at(-1)}}\n\n\\Image[band.png]{title=Band}\n\n\\Video[band.mp4]\n\n\\a[notes.txt]\n`,
      'wiki/exam/2017/notes.txt': 'notes',
      [`wiki-media/${imagePath}`]: 'image',
      [`wiki-media/${videoPath}`]: 'video',
    },
    pre_exec: publish ? [
      ['git', ['-C', '../wiki-media', 'init', '-b', 'main']],
      ['git', ['-C', '../wiki-media', 'add', '.']],
      ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
      ['git', ['-C', '../wiki-media', 'remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki-media.git']],
      ...MAKE_GIT_REPO_PRE_EXEC,
      ['git', ['checkout', '-b', 'dev']],
    ] : [],
    assert_xpath: {
      [`${output}/${solution}`]: [
        `//x:a[@href='${imageHref}']/x:img[@src='${imageHref}']`,
        `//x:figcaption/x:a[@href='${relative(`${output}/-/file/${imagePath}${publish ? '' : '.html'}`)}']/x:b[text()=' Details']/x:span[@aria-hidden='true']`,
        `//x:video[@src='${videoHref}']`,
        `//x:a[@href='${fileHref}' and text()='notes.txt']`,
      ],
    },
  })
}
assert_cli('publish: local media repository can be a detached submodule under -/media', {
  args: ['--dry-run', '--publish'],
  cwd: 'wiki',
  env: { GIT_ALLOW_PROTOCOL: 'file' },
  filesystem: {
    'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '-/media' } } }),
    'wiki/index.bigb': '= Home\n\n\\Image[diagram.svg]\n',
    'wiki/-/placeholder': '',
    'wiki-media/diagram.svg': '<svg/>',
    'wiki-media/not-an-article.bigb': '\\UnknownMacro',
  },
  pre_exec: [
    ['git', ['-C', '../wiki-media', 'init', '-b', 'main']],
    ['git', ['-C', '../wiki-media', 'add', '.']],
    ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
    ['git', ['init']],
    ['git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', '../wiki-media', 'media']],
    ['git', ['mv', '--', 'media', '-/media']],
    ['git', ['-C', '-/media', 'remote', 'set-url', 'origin', 'git@github.com:ourbigbook/wiki-media.git']],
    ['git', ['-C', '-/media', 'checkout', '--detach']],
    ['git', ['add', '.']],
    ['git', ['commit', '-m', 'source']],
    ['git', ['remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki.git']],
  ],
  assert_stdout_not_contains: ['push origin HEAD:refs/heads/'],
  assert_xpath: {
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
      "//x:img[@src='diagram.svg']",
    ],
  },
  assert_contains: {
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/diagram.svg`]: ['<svg/>'],
  },
})
for (const collision of ['index.html', 'index.html/diagram.svg', 'subdir']) {
assert_cli(`publish: local media repository rejects output collision ${collision}`, {
  args: ['--dry-run', '--publish'],
  cwd: 'wiki',
  filesystem: {
    'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../wiki-media' } } }),
    'wiki/index.bigb': '= Home\n\n\\Include[subdir/paper]\n',
    'wiki/subdir/paper.bigb': '= Paper\n',
    [`wiki-media/${collision}`]: 'must not overwrite output',
  },
  pre_exec: [
    ['git', ['-C', '../wiki-media', 'init', '-b', 'main']],
    ['git', ['-C', '../wiki-media', 'add', '.']],
    ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
    ['git', ['-C', '../wiki-media', 'remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki-media.git']],
    ...MAKE_GIT_REPO_PRE_EXEC,
    ['git', ['checkout', '-b', 'dev']],
  ],
  assert_exit_status: 1,
  assert_stderr_contains: [`local media collides with ${collision === 'subdir' ? 'source' : 'generated output'}: ${collision.split('/')[0]}`],
  assert_stdout_not_contains: ['push -f origin'],
  assert_xpath: collision === 'subdir' ? {} : {
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: ["//x:h1"],
  },
})
}
for (const used of [false, true]) {
  const output = `wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages`
  assert_cli(`publish: used media only preserves collision checks for selected files, used=${used}`, {
    args: ['--dry-run', '--publish', '--jobs', '1'],
    cwd: 'wiki',
    timeout: 15000,
    filesystem: {
      'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../wiki-media', usedMediaOnly: true } } }),
      'wiki/index.bigb': `= Home\n${used ? '\n\\a[index.html]\n' : ''}`,
      'wiki-media/index.html': 'must not overwrite output',
    },
    pre_exec: [
      ['git', ['-C', '../wiki-media', 'init', '-b', 'main']],
      ['git', ['-C', '../wiki-media', 'add', '.']],
      ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
      ['git', ['-C', '../wiki-media', 'remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki-media.git']],
      ...MAKE_GIT_REPO_PRE_EXEC,
      ['git', ['checkout', '-b', 'dev']],
    ],
    assert_exit_status: used ? 1 : 0,
    assert_stderr_contains: used ? ['local media collides with generated output: index.html'] : [],
    assert_xpath: { [`${output}/index.html`]: ['//x:h1'] },
  })
}
assert_cli('publish: used media only removes previously published unused files', {
  args: ['--dry-run', '--publish', '--jobs', '1'],
  cwd: 'wiki',
  timeout: 15000,
  filesystem: {
    'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../wiki-media' } } }),
    'wiki/index.bigb': '= Home\n',
    'wiki/ordinary.txt': 'ordinary source asset',
    'wiki-media/unused.mp4': 'unused video',
  },
  pre_exec: [
    ['git', ['-C', '../wiki-media', 'init', '-b', 'main']],
    ['git', ['-C', '../wiki-media', 'add', '.']],
    ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
    ['git', ['-C', '../wiki-media', 'remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki-media.git']],
    ...MAKE_GIT_REPO_PRE_EXEC,
    ['git', ['checkout', '-b', 'dev']],
    ['ourbigbook', ['--dry-run', '--publish', '--jobs', '1']],
    { filesystem_update: {
      'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../wiki-media', usedMediaOnly: true } } }),
    } },
    ['git', ['add', 'ourbigbook.json']],
    ['git', ['commit', '-m', 'publish only used media']],
  ],
  assert_contains: {
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/-/raw/ordinary.txt`]: ['ordinary source asset'],
  },
  assert_not_exists: ['unused.mp4', '-/raw/unused.mp4', '-/file/unused.mp4.html'].map(
    p => `wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${p}`),
})
for (const value of [true, 'true']) {
  assert_cli(`publish: used media only rejects invalid configuration, value=${JSON.stringify(value)}`, {
    args: ['--publish-no-convert'],
    filesystem: {
      'index.bigb': '= Home\n',
      'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '_media', usedMediaOnly: value } } }),
    },
    assert_exit_status: 1,
    assert_stderr_contains: [value === true
      ? 'media provider usedMediaOnly cannot be combined with --publish-no-convert'
      : 'media provider "local" usedMediaOnly must be a boolean'],
  })
}
assert_cli('media providers: usedMediaOnly tracks edited references in cached local builds', {
  args: ['.', '--jobs', '2'],
  timeout: 15000,
  filesystem: {
    'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '_media', usedMediaOnly: true } } }),
    'index.bigb': '= Home\n\n\\Image[first.svg]\n',
    '_media/first.svg': '<svg>first</svg>',
    '_media/second.svg': '<svg>second</svg>',
    '_media/unused.mp4': 'unused video',
  },
  pre_exec: [
    ['ourbigbook', ['.', '--jobs', '1']],
    ['ourbigbook', ['.', '--jobs', '2']],
    { filesystem_update: { 'index.bigb': '= Home\n\n\\Image[second.svg]\n' } },
  ],
  assert_contains: { [`${TMP_DIRNAME}/html/-/raw/second.svg`]: ['second'] },
  assert_xpath: { [`${TMP_DIRNAME}/html/-/dir/index.html`]: ["//x:a[contains(@href, 'second.svg')]" ] },
  assert_not_contains: { [`${TMP_DIRNAME}/html/-/dir/index.html`]: ['first.svg', 'unused.mp4'] },
  assert_not_exists: [`${TMP_DIRNAME}/html/-/raw/unused.mp4`, `${TMP_DIRNAME}/html/-/file/unused.mp4.html`],
})
assert_cli('media providers: usedMediaOnly works with --no-db', {
  args: ['.', '--no-db'],
  filesystem: {
    'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '_media', usedMediaOnly: true } } }),
    'index.bigb': '= Home\n\n\\Image[used.svg]\n',
    '_media/used.svg': '<svg>used</svg>',
    '_media/unused.mp4': 'unused video',
  },
  assert_contains: { [`${TMP_DIRNAME}/html/-/raw/used.svg`]: ['used'] },
  assert_not_exists: [`${TMP_DIRNAME}/html/-/raw/unused.mp4`, `${TMP_DIRNAME}/html/-/file/unused.mp4.html`],
})
for (const previousOutput of ['large', 'empty', 'locked']) {
  const output = `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages`
  // Without quiet cleanup these names produce more than spawnSync's 1 MiB buffer.
  const staleFiles = Object.fromEntries(Array.from({ length: previousOutput === 'large' ? 6000 : 0 }, (_, i) => [
    `wiki/${output}/stale/${String(i).padStart(5, '0')}-${'x'.repeat(180)}.txt`, 'old',
  ]))
  assert_cli(`publish: local media repository cleanup ${previousOutput} previous output`, {
    args: ['--dry-run', '--publish'],
    cwd: 'wiki',
    filesystem: {
      'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../wiki-media' } } }),
      'wiki/index.bigb': '= Home\n\n\\Image[diagram.svg]\n',
      'wiki-media/diagram.svg': '<svg>current</svg>',
    },
    pre_exec: [
      ['git', ['-C', '../wiki-media', 'init', '-b', 'main']],
      ['git', ['-C', '../wiki-media', 'add', '.']],
      ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
      ['git', ['-C', '../wiki-media', 'remote', 'add', 'origin', 'git@github.com:ourbigbook/wiki-media.git']],
      ...MAKE_GIT_REPO_PRE_EXEC,
      ['git', ['checkout', '-b', 'dev']],
      ['git', ['clone', '.', `${TMP_DIRNAME}/publish`]],
      { filesystem_update: {
        ...staleFiles,
        [`wiki/${output}/diagram.svg`]: '<svg>previous publish</svg>',
      } },
      ['git', ['-C', output, 'init']],
      ...(previousOutput !== 'empty' ? [
        ['git', ['-C', output, 'add', '.']],
        ['git', ['-C', output, 'commit', '--quiet', '-m', 'previous output']],
      ] : []),
      { filesystem_update: {
        [`wiki/${output}/untracked.txt`]: 'left by interrupted publish',
        ...(previousOutput === 'locked' ? { [`wiki/${output}/.git/index.lock`]: '' } : {}),
      } },
    ],
    ...(previousOutput === 'locked' ? {
      assert_exit_status: 1,
      assert_stderr_contains: ['index.lock'],
      assert_stdout_not_contains: ['extract_ids:', 'push -f origin'],
    } : {
      assert_contains: { [`wiki/${output}/diagram.svg`]: ['<svg>current</svg>'] },
      assert_not_exists: [`wiki/${output}/stale`, `wiki/${output}/untracked.txt`],
      assert_xpath: { [`wiki/${output}/index.html`]: ["//x:img[@src='diagram.svg']"] },
    }),
  })
}
assert_cli(
  'timestamps are tracked separately for different --output-format',
  {
    args: ['--output-format', 'bigb', '.'],
    filesystem: {
      'index.bigb': `= Toplevel\n\nHello \\i[world]!\n`,
      'ourbigbook.json': `{
}
`,
    },
    pre_exec: [
      {
        cmd: ['ourbigbook', ['--output-format', 'html', '.']],
      },
      {
        cmd: ['ourbigbook', ['--output-format', 'bigb', '.']],
      },
      {
        filesystem_update: {
          'index.bigb': `= Toplevel\n\nHello \\i[world2]!\n`,
        }
      },
      {
        cmd: ['ourbigbook', ['--output-format', 'html', '.']],
      },
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:i[text()='world2']",
      ],
    },
    assert_bigb: {
      [`${TMP_DIRNAME}/bigb/index.bigb`]: `= Toplevel\n\nHello \\i[world2]!\n`,
    },
  }
)
assert_cli('bigb output: synonym with split_headers does not produce redirect files',
  {
    args: ['--split-headers', '--output-format', 'bigb', '.'],
    convert_opts: { split_headers: true },
    convert_dir: true,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Notindex 2

= Notindex 2 2
{synonym}
`,
    },
    // Just for sanity, not the actual test.
    assert_bigb: {
      [`${TMP_DIRNAME}/bigb/notindex-split.bigb`]: `= Notindex
`,
      [`${TMP_DIRNAME}/bigb/notindex-2.bigb`]: `= Notindex 2

= Notindex 2 2
{synonym}
`,
    },
    assert_not_exists: [
      `${TMP_DIRNAME}/bigb/notindex-2-2.bigb`,
      // The actual test.
      `${TMP_DIRNAME}/bigb/notindex-2-2.html`,
      `${TMP_DIRNAME}/html/notindex-2-2.bigb`,
      `${TMP_DIRNAME}/html/notindex-2-2.html`,
    ],
  }
)
assert_cli(
  'math: builtin math defines work',
  {
    stdin: `$$
\\dv{x^2}{x}
$$
`,
  }
)
assert_cli(
  'raw: bigb source files are copied into raw',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[subdir]
\\Include[subdir/notindex]
`,
      'notindex.bigb': `= Notindex\n`,
      'subdir/index.bigb': `= Subdir\n`,
      'subdir/notindex.bigb': `= Subdir/notindex\n`,
      'main.scss': ``,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/index.bigb`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/notindex.bigb`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/index.bigb`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/notindex.bigb`,
      // Also the source of other converted formats like SCSS.
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/main.scss`,
    ]
  }
)
assert_cli(
  // Due to https://docs.github.com/todo/1 should be 1 triple conversion
  // stopped failing. But it should fail.
  'x: to undefined ID fails each time despite timestamp skip',
  {
    args: ['.'],
    assert_exit_status: 1,
    filesystem: {
      'index.bigb': `= Toplevel

<asdf>
`,
    },
    pre_exec: [
      {
        cmd: ['ourbigbook', ['.']],
        status: 1,
      },
      {
        cmd: ['ourbigbook', ['.']],
        status: 1,
      },
    ],
  }
)
assert_cli(
  'raw: link simple',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\a[myfile.txt]
`,
      'myfile.txt': `asdf
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/myfile.txt' and text()='myfile.txt']`,
      ],
    },
  }
)
assert_cli(
  'raw: link does not exist',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\a[myfile.txt]
`,
    },
    assert_exit_status: 1,
  }
)
assert_cli(
  'raw: directory listings simple',
  {
    args: ['-S', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\a[.][link to root]

\\a[/][link to root abs]

\\a[subdir][link to subdir]

\\a[subdir/subdir2][link to subdir2]

\\a[index.html][toplevel to index.html]

\\a[_index.html][toplevel to _index.html]

\\a[subdir/index.html][toplevel to subdir/index.html]

\\Include[subdir]
\\Include[subdir/subdir2]

== subdir
{file}

== subdir/subdir2
{file}
`,
      'subdir/index.bigb': `= Subdir

\\a[..][link to root]

\\a[/][link to root abs]

\\a[.][link to subdir]

\\a[subdir2][link to subdir2]
`,
      'myfile.txt': `myfile.txt line1

myfile.txt line2
`,
      // An image and video to make sure the image handling is taken care of on file autogen. Yes there was a bug.
      'myfile-autogen.png': `aaa`,
      'myfile-autogen.mp4': `aaa`,

      // File and dir autogen escaping of magic OBB characters. Everything breaks everything.
      // Directory.
      '[/hello.txt': `aaa`,
      // File.
      '[.txt': `aaa`,

      // HTML escapes don't blow things up.
      '&.txt': `aaa`,

      'index.html': '',
      '_index.html': '',
      'subdir/myfile-subdir.txt': `myfile-subdir.txt line1

myfile-subdir.txt line2
`,
      'subdir/index.html': '',
      'subdir/subdir2/index.bigb': `= Subdir2

\\a[../..][link to root]

\\a[..][link to subdir]

\\a[.][link to subdir2]
`,
      'subdir/subdir2/myfile-subdir2.txt': `ab`,
      '.git/myfile-git.txt': `ab`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/myfile.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/myfile-autogen.png`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/myfile-autogen.mp4`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/_index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/myfile-subdir.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/[.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/[/hello.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/&.txt`,

      // Auto-generated {file} by ourbigbook CLI.
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/myfile.txt.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/index.html.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/_index.html.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/subdir/index.html.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt.html`,
    ],
    assert_not_exists: [
      // Ignored directories are not listed.
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/.git/index.html`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/index.html' and text()='subdir' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/subdir__subdir']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/subdir2/index.html' and text()='subdir2' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/subdir/subdir2__subdir/subdir2']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/index.html' and text()='link to root']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/index.html' and text()='link to root abs']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/index.html' and text()='link to subdir']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/subdir2/index.html' and text()='link to subdir2']`,

        `//x:a[@href='${ourbigbook.RAW_PREFIX}/index.html' and text()='toplevel to index.html']`,
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/_index.html' and text()='toplevel to _index.html']`,
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/subdir/index.html' and text()='toplevel to subdir/index.html']`,
      ],
      [`${TMP_DIRNAME}/html/subdir.html`]: [
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/index.html' and text()='link to root']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/index.html' and text()='link to root abs']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/index.html' and text()='link to subdir']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/subdir2/index.html' and text()='link to subdir2']`,
      ],
      [`${TMP_DIRNAME}/html/subdir/subdir2.html`]: [
        `//x:a[@href='../${ourbigbook.DIR_PREFIX}/index.html' and text()='link to root']`,
        `//x:a[@href='../${ourbigbook.DIR_PREFIX}/subdir/index.html' and text()='link to subdir']`,
        `//x:a[@href='../${ourbigbook.DIR_PREFIX}/subdir/subdir2/index.html' and text()='link to subdir2']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/index.html`]: [
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/myfile.txt.html' and text()='myfile.txt']`,
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/index.bigb.html' and text()='index.bigb']`,
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/index.html.html' and text()='index.html']`,
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/_index.html.html' and text()='_index.html']`,

        `//x:a[@href='subdir/index.html' and text()='subdir/']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/subdir/index.html`]: [
        `//x:a[@href='../../../${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt.html' and text()='myfile-subdir.txt']`,
        `//x:a[@href='../../../${ourbigbook.FILE_PREFIX}/subdir/index.html.html' and text()='index.html']`,

        `//x:a[@href='subdir2/index.html' and text()='subdir2/']`,
        `//x:a[@href='../index.html' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/subdir/subdir2/index.html`]: [
        `//x:a[@href='../../index.html' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,
        `//x:a[@href='../index.html' and text()='subdir']`,
      ],

      // Auto-generated {file} by ourbigbook CLI.
      // It feels natural to slot testing for that here.
      [`${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/myfile.txt.html`]: [
        // We actually get the full path always on the title of a {file} header.
        "//x:h1//x:a[text()='myfile.txt']",
        "//x:code[starts-with(text(), 'myfile.txt line1')]",
        `//x:a[@href='../../${ourbigbook.DIR_PREFIX}/index.html' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,
        `//x:a[@href='../../${ourbigbook.RAW_PREFIX}/myfile.txt' and text()='myfile.txt' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/myfile.txt__myfile.txt']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt.html`]: [
        "//x:title[text()='subdir/myfile-subdir.txt']",
        "//x:h1//x:a[text()='subdir/myfile-subdir.txt']",
        "//x:code[starts-with(text(), 'myfile-subdir.txt line1')]",
        `//x:a[@href='../../../${ourbigbook.DIR_PREFIX}/index.html' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,
        `//x:a[@href='../../../${ourbigbook.DIR_PREFIX}/subdir/index.html' and text()='subdir' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt__subdir']`,
        `//x:a[@href='../../../${ourbigbook.RAW_PREFIX}/subdir/myfile-subdir.txt' and text()='myfile-subdir.txt' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt__subdir/myfile-subdir.txt']`,
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/index.html`]: [
        // ../ not added to root listing.
        `//x:a[text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,

        // Ignored files don't show on listing.
        "//x:a[text()='.git']",
        "//x:a[text()='.git/']",
      ],
    },
  }
)
assert_cli(
  'raw: directory listings without .html',
  {
    args: ['-S', '.'],
    filesystem: {
      'ourbigbook.json': `{
  "htmlXExtension": false
}`,
      'index.bigb': `= Toplevel

\\a[.][link to root]

\\a[subdir][link to subdir]

\\a[subdir/subdir2][link to subdir2]

\\a[index.html][toplevel to index.html]

\\a[_index.html][toplevel to _index.html]

\\a[subdir/index.html][toplevel to subdir/index.html]

\\Include[subdir]
\\Include[subdir/subdir2]

== subdir
{file}

== subdir/subdir2
{file}
`,
      'subdir/index.bigb': `= Subdir

\\a[..][link to root]

\\a[.][link to subdir]

\\a[subdir2][link to subdir2]
`,
      'myfile.txt': `ab`,
      'index.html': '',
      '_index.html': '',
      'subdir/myfile-subdir.txt': `ab`,
      'subdir/index.html': '',
      'subdir/subdir2/index.bigb': `= Subdir2

\\a[../..][link to root]

\\a[..][link to subdir]

\\a[.][link to subdir2]
`,
      'subdir/subdir2/myfile-subdir2.txt': `ab`,
      '.git/myfile-git.txt': `ab`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/myfile.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/_index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/myfile-subdir.txt`,

      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/myfile.txt.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/index.html.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/_index.html.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/subdir/index.html.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt.html`,
    ],
    assert_not_exists: [
      // Ignored directories are not listed.
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/.git/index.html`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir' and text()='subdir' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/subdir__subdir']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/subdir2' and text()='subdir2' and @${ourbigbook.Macro.TEST_DATA_HTML_PROP}='${ourbigbook.FILE_PREFIX}/subdir/subdir2__subdir/subdir2']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}' and text()='link to root']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir' and text()='link to subdir']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/subdir2' and text()='link to subdir2']`,

        `//x:a[@href='${ourbigbook.RAW_PREFIX}/index.html' and text()='toplevel to index.html']`,
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/_index.html' and text()='toplevel to _index.html']`,
        `//x:a[@href='${ourbigbook.RAW_PREFIX}/subdir/index.html' and text()='toplevel to subdir/index.html']`,
      ],
      [`${TMP_DIRNAME}/html/subdir.html`]: [
        `//x:a[@href='${ourbigbook.DIR_PREFIX}' and text()='link to root']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir' and text()='link to subdir']`,
        `//x:a[@href='${ourbigbook.DIR_PREFIX}/subdir/subdir2' and text()='link to subdir2']`,
      ],
      [`${TMP_DIRNAME}/html/subdir/subdir2.html`]: [
        `//x:a[@href='../${ourbigbook.DIR_PREFIX}' and text()='link to root']`,
        `//x:a[@href='../${ourbigbook.DIR_PREFIX}/subdir' and text()='link to subdir']`,
        `//x:a[@href='../${ourbigbook.DIR_PREFIX}/subdir/subdir2' and text()='link to subdir2']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/index.html`]: [
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/myfile.txt' and text()='myfile.txt']`,
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/index.bigb' and text()='index.bigb']`,
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/index.html' and text()='index.html']`,
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/_index.html' and text()='_index.html']`,

        `//x:a[@href='subdir' and text()='subdir/']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/subdir/index.html`]: [
        `//x:a[@href='../../../${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt' and text()='myfile-subdir.txt']`,
        `//x:a[@href='../../../${ourbigbook.FILE_PREFIX}/subdir/index.html' and text()='index.html']`,

        `//x:a[@href='subdir2' and text()='subdir2/']`,
        `//x:a[@href='..' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/subdir/subdir2/index.html`]: [
        `//x:a[@href='../..' and text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,
        `//x:a[@href='..' and text()='subdir']`,
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/index.html`]: [
        // ../ not added to root listing.
        `//x:a[text()='${ourbigbook.FILE_ROOT_PLACEHOLDER}']`,

        // Ignored files don't show on listing.
        "//x:a[text()='.git']",
        "//x:a[text()='.git/']",
      ],
    },
  }
)
assert_cli(
  'raw: directory listings link to _file when split pages are turned off',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel

== hasbigb.txt
{file}

Some content
`,
      'myfile.txt': `myfile.txt line1

myfile.txt line2
`,
      'hasbigb.txt': `hasbigb.txt line1

hasbigb.txt line2
`,
      'subdir/myfile-subdir.txt': `myfile-subdir.txt line1

myfile-subdir.txt line2
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/myfile.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/myfile-subdir.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/myfile.txt.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/hasbigb.txt.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt.html`,
    ],
    assert_xpath: {
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/index.html`]: [
        // Link to _raw without split. This is a simple behaviour to work reasonably when {file} headers
        // don't get their own separate file. The other possibility would be to always autogen without split,
        // but then we would have to worry about not adding autogen to db to avoid ID conflicts. Doable as well,
        `//x:a[@href='../../${ourbigbook.FILE_PREFIX}/myfile.txt.html' and text()='myfile.txt']`,
      ],
      [`${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/subdir/index.html`]: [
        `//x:a[@href='../../../${ourbigbook.FILE_PREFIX}/subdir/myfile-subdir.txt.html' and text()='myfile-subdir.txt']`,
      ],
    },
  }
)
assert_cli(
  'raw: root directory listing in publish does not show publish',
  {
    args: ['--dry-run', '--publish'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'not-ignored.txt': ``,
      'ourbigbook.json': `{
}
`,
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.DIR_PREFIX}/index.html`]: [
        // ../ not added to root listing.
        "//x:a[text()='..']",
      ],
    },
  }
)

// ignores
assert_cli(
  'json: ignore: is used in conversion',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'ignored-top.txt': ``,
      'not-ignored.txt': ``,
      'a.ignore': ``,

      'subdir/ignored.txt': ``,
      'subdir/ignored-top.txt': ``,
      'subdir/not-ignored.txt': ``,
      'subdir/a.ignore': ``,

      'subdir-dont/a.ignore': ``,
      'subdir-dont/subdir/a.ignore': ``,

      'subdir-ignored/default.txt': ``,

      // All files of this subdir are ignored, but not the subdir itself.
      'subdir-ignore-files/a.ignore': ``,

      'ourbigbook.json': `{
  "ignore": [
    "ignored-top\\\\.txt",
    "subdir/ignored\\\\.txt",
    "subdir-ignored",
    ".*\\\\.ignore"
  ],
  "dontIgnore": [
    "subdir-dont/.*\\\\.ignore"
  ]
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/not-ignored.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/not-ignored.txt`,

      // Only applies to full matches.
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/ignored-top.txt`,

      // dontIgnore overrides previous ignores.
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir-dont/a.ignore`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir-dont/subdir/a.ignore`,

      // Directory conversion does not blow up when all files in directory are ignored.
      `${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/subdir-ignore-files/index.html`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/ignored-top.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/ignored.txt`,

      // If a directory is ignored, we don't recurse into it at all.
      `${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/subdir-ignored/index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir-ignored/default.txt`,

      // Ignore by extension.
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/a.ignore`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/a.ignore`,
    ],
  }
)
assert_cli(
  'json: ignore is used in publish',
  {
    args: ['--dry-run', '--publish'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'ignored.txt': ``,
      'not-ignored.txt': ``,
      'ourbigbook.json': `{
  "ignore": [
    "ignored.txt"
  ]
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/not-ignored.txt`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/ignored.txt`,
    ],
  }
)
assert_cli(
  'json: ignore: works if pointing to ignored directory',
  {
    args: ['ignored'],
    filesystem: {
      'ignored/notindex.bigb': `\\reserved_undefined
`,
      'ourbigbook.json': `{
  "ignore": [
    "ignored"
  ]
}
`,
    },
  }
)
assert_cli(
  'json: ignore: works if pointing inside ignored directory',
  {
    args: ['ignored/subdir'],
    filesystem: {
      'ignored/subdir/notindex.bigb': `\\reserved_undefined
`,
      'ourbigbook.json': `{
  "ignore": [
    "ignored"
  ]
}
`,
    },
  }
)
// ignores
assert_cli(
  'json: ignoreConvert: ignores files for convertion but adds them on listings',
  {
    args: ['.'],
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'bigb-ignored.bigb': `= Bigb ignored
`,
      'scss-ignored.scss': ``,
      'scss-not-ignored.scss': ``,
      'subdir-ignored/style.scss': ``,
      'ourbigbook.json': `{
  "ignoreConvert": [
    "bigb-ignored\\\\.bigb",
    "scss-ignored\\\\.scss",
    "subdir-ignored"
  ]
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.DIR_PREFIX}/index.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/bigb-ignored.bigb`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-ignored.scss`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-not-ignored.scss`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-not-ignored.css`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir-ignored/style.scss`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/bigb-ignored.html`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-ignored.css`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir-ignored/style.css.`,
    ],
  }
)
assert_cli(
  'json: dontIgnoreConvert: overrides ignoreConvert basic',
  {
    args: ['.'],
    filesystem: {
      'scss-dont.scss': ``,
      'scss-ignored.scss': ``,
      'subdir/scss-ignored.scss': ``,
      'ourbigbook.json': `{
  "ignoreConvert": [
    ".*\\\\.scss"
  ],
  "dontIgnoreConvert": [
    "scss-dont.scss"
  ]
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-dont.scss`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-dont.css`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-ignored.scss`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/scss-ignored.scss`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/scss-ignored.css`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/scss-ignored.css.`,
    ],
  }
)
assert_cli(
  'json: dontIgnoreConvert: overrides ignoreConvert for publish',
  {
    args: ['--dry-run', '--publish'],
    pre_exec: publish_pre_exec,
    filesystem: {
      'scss-dont.scss': ``,
      'scss-ignored.scss': ``,
      'subdir/scss-ignored.scss': ``,
      'ourbigbook.json': `{
  "ignoreConvert": [
    ".*\\\\.scss"
  ],
  "dontIgnoreConvert": [
    "scss-dont.scss"
  ]
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/scss-dont.scss`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/scss-dont.css`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/scss-ignored.scss`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/subdir/scss-ignored.scss`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/scss-ignored.css`,
      `${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/${ourbigbook.RAW_PREFIX}/subdir/scss-ignored.css.`,
    ],
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/253
  'git: .gitignore ignores files from toplevel directory conversion',
  {
    args: ['.'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'ignored.txt': ``,
      'not-ignored.txt': ``,
      'subdir/ignored.txt': ``,
      'subdir/not-ignored.txt': ``,
      'ignored-subdir/1.txt': ``,
      'ignored-subdir/2.txt': ``,
      '.gitignore': `ignored.txt
ignored-subdir
`,
      'ourbigbook.json': `{}`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/not-ignored.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/not-ignored.txt`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/ignored.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/ignored.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/ignored-subdir/1.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/ignored-subdir/2.txt`,
    ],
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/253
  'git: .gitignore ignores files from subdirectory conversion',
  {
    args: ['subdir'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'ignored.txt': ``,
      'not-ignored.txt': ``,
      'subdir/ignored.txt': ``,
      'subdir/not-ignored.txt': ``,
      '.gitignore': `ignored.txt
ignored-subdir
`,
      'ourbigbook.json': `{
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/not-ignored.txt`,
    ],
    assert_not_exists: [
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/not-ignored.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/ignored.txt`,
      `${TMP_DIRNAME}/html/${ourbigbook.RAW_PREFIX}/subdir/ignored.txt`,
    ],
  }
)
assert_cli(
  // https://github.com/ourbigbook/ourbigbook/issues/253
  'git: .gitignore ignores individual files from conversion',
  {
    args: ['tmp.bigb'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'tmp.bigb': `= Tmp

\\asdf
`,
      '.gitignore': `tmp.bigb
`,
      'ourbigbook.json': `{
}
`,
    },
  }
)
assert_cli(
  'git: .gitignore is used in --web conversion',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '.'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'tmp.bigb': `= Tmp

\\asdf
`,
      '.gitignore': `tmp.bigb
`,
      'ourbigbook.json': `{
}
`,
    },
  }
)
assert_cli(
  'git: conversion of single file in git directory works',
  {
    args: ['index.bigb'],
    pre_exec: MAKE_GIT_REPO_PRE_EXEC,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      '.gitignore': `tmp.bigb
`,
      'ourbigbook.json': `{
}
`,
    },
    assert_exists: [
      `${TMP_DIRNAME}/html/index.html`,
    ],
  }
)

assert_cli(
  '--web preserves links to disambiguated filename IDs',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '-j', '1', '.'],
    filesystem: {
      'index.bigb': '= Root\n\n\\Include[homology]\n\n== Homological algebra\n\nSee <homology>.\n',
      'homology.bigb': '= Homology\n{disambiguate=mathematics}\n',
      'ourbigbook.json': '{}\n',
    },
    assert_bigb: {
      [`${TMP_DIRNAME}/web/homological-algebra.bigb`]: '= Homological algebra\n\nSee <homology>.\n',
      [`${TMP_DIRNAME}/web/homology.bigb`]: '= Homology\n{disambiguate=mathematics}\n',
    },
  }
)
assert_cli(
  '--web preserves possessive magic links when splitting articles',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '-j', '1', '.'],
    filesystem: {
      'index.bigb': '= Root\n\n\\Include[physicist]\n\\Include[optics]\n',
      'physicist.bigb': '= Physicist\n\n== Nicolaas Bloembergen\n{c}\n',
      'optics.bigb': "= Optics\n\n== Nonlinear optics\n\n<Nicolaas Bloembergen's> work uses a <laser's> light.\n\n== Laser\n",
      'ourbigbook.json': '{}\n',
    },
    assert_bigb: {
      [`${TMP_DIRNAME}/web/nonlinear-optics.bigb`]: "= Nonlinear optics\n\n<Nicolaas Bloembergen's> work uses a <laser's> light.\n",
    },
  }
)
assert_cli(
  '--web preserves scoped links to quoted titles when splitting articles',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '-j', '1', '.'],
    filesystem: {
      'index.bigb': '= Root\n\n\\Include[books]\n\\Include[updates]\n',
      'books.bigb': '= Books\n{scope}\n\n== "Some" title\n',
      'updates.bigb': '= Updates\n{scope}\n\n== New finds\n\nSee <Books/Some title>.\n',
      'ourbigbook.json': '{}\n',
    },
    assert_bigb: {
      [`${TMP_DIRNAME}/web/updates/new-finds.bigb`]: '= New finds\n\nSee <Books/Some title>.\n',
    },
  }
)
assert_cli(
  '--web preserves plural links to accented titles when splitting articles',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '-j', '1', '.'],
    filesystem: {
      'index.bigb': '= Root\n\n\\Include[physics]\n\\Include[biochemistry-author]\n',
      'physics.bigb': '= Physics\n\n== Ångström\n',
      'biochemistry-author.bigb': '= Biochemistry author\n\n== Gabriele Varani\n{c}\n\nDistances in <angstroms>.\n',
      'ourbigbook.json': '{}\n',
    },
    assert_bigb: {
      [`${TMP_DIRNAME}/web/gabriele-varani.bigb`]: '= Gabriele Varani\n{c}\n\nDistances in <angstroms>.\n',
    },
  }
)
assert_cli(
  '--web removes explicit IDs only from split primary headers',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '-j', '1', '.'],
    filesystem: {
      'index.bigb': '= Root\n\n== Child\n{id=custom}\n\n= Alias\n{synonym}\n{id=other}\n\nSee <custom>.\n',
      'ourbigbook.json': '{}\n',
    },
    assert_contains: {
      [`${TMP_DIRNAME}/web/custom.bigb`]: ['= Child\n', '{synonym}', '{id=other}', 'See <custom>.'],
    },
    assert_not_contains: {
      [`${TMP_DIRNAME}/web/custom.bigb`]: ['{id=custom}'],
    },
  }
)
assert_cli(
  '--web-dry on simple repository',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '.'],
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'ourbigbook.json': `{
}
`,
    },
  }
)
assert_cli(
  '--web does not autogenerate _file, _raw, _dir and nosplit',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

== subdir/myfile2.txt
{file}
`,
      'ourbigbook.json': `{}\n`,
      'subdir/myfile.txt': `hello\n`,
      'subdir/myfile2.txt': `hello 2\n`,
    },
    assert_exists: [
      // Sanity check.
      `${TMP_DIRNAME}/web/index.bigb`,
      `${TMP_DIRNAME}/web/${ourbigbook.FILE_PREFIX}/subdir/myfile2.txt.bigb`,
    ],
    assert_not_exists: [
      // Actual test.
      `${TMP_DIRNAME}/web/nosplit.bigb`,
      `${TMP_DIRNAME}/web/split.bigb`,
      `${TMP_DIRNAME}/web/${ourbigbook.FILE_PREFIX}/index.bigb.html`,
      `${TMP_DIRNAME}/web/${ourbigbook.FILE_PREFIX}/ourbigbook.json.html`,
      `${TMP_DIRNAME}/web/${ourbigbook.RAW_PREFIX}`,
      `${TMP_DIRNAME}/web/${ourbigbook.RAW_PREFIX}/subdir`,
      `${TMP_DIRNAME}/web/${ourbigbook.RAW_PREFIX}/subdir/myfile.txt`,
      `${TMP_DIRNAME}/web/${ourbigbook.DIR_PREFIX}`,
      `${TMP_DIRNAME}/web/${ourbigbook.DIR_PREFIX}/subdir`,
    ],
  }
)
assert_cli(
  '--web-dry on single file',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', 'index.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'ourbigbook.json': `{
}
`,
    },
  }
)
assert_cli(
  '--web fixes up links to files inside scopes',
  {
    args: ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '.'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[-/file/subdir/myfile.txt]

== h2
{scope}

=== h3

\\a[ourbigbook.json]{id=rel}

\\a[/ourbigbook.json]{id=abs}

== subdir/myfile2.txt
{file}

\\a[subdir/myfile2.txt]{id=toplevel-to-subdir}
`,
      [`${ourbigbook.FILE_PREFIX}/subdir/myfile.txt.bigb`]: `= myfile.txt
{file}

My txt.

\\a[../ourbigbook.json]
`,
      // This fixture deliberately opts into hand-written sources under -/file.
      'ourbigbook.json': JSON.stringify({ dontIgnore: ['-', '-/file(/.*)?'] }),
      'subdir/myfile.txt': `file contents\n`,
      'subdir/myfile2.txt': `file contents 2\n`,
    },
    assert_contains: {
      [`${TMP_DIRNAME}/web/h2/h3.bigb`]: [
        '\\a[../ourbigbook.json]{id=rel}',
        '\\a[/ourbigbook.json]{id=abs}',
      ],
      [`${TMP_DIRNAME}/web/${ourbigbook.FILE_PREFIX}/subdir/myfile.txt.bigb`]: [
        // We want full paths here so that web uploads can work without
        // the path external parameter, plus shows nicer on web UI.
        /^= subdir\/myfile\.txt\n/,
        '\\a[../ourbigbook.json]',
      ],
      [`${TMP_DIRNAME}/web/${ourbigbook.FILE_PREFIX}/subdir/myfile2.txt.bigb`]: [
        /^= subdir\/myfile2\.txt/,
        // TODO even better here would be to resolve down to \\a[myfile.txt].
        '\\a[../subdir/myfile2.txt]{id=toplevel-to-subdir}',
      ],
    },
  }
)
assert_cli(
  `ourbgbook.json: publishOptions takes effect when publishing`,
  {
    args: ['--dry-run', '--publish', '.'],
    pre_exec: [
      ['ourbigbook', '.'],
    ].concat(MAKE_GIT_REPO_PRE_EXEC),
    filesystem: {
      'index.bigb': `= Toplevel

<Notindex>

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
      'ourbigbook.json': `{
  "publishOptions": {
    "htmlXExtension": false,
    "ourbigbook_json": {
      "toSplitHeaders": true,
      "xPrefix": "https://ourbigbook.com/cirosantilli/"
    }
  }
}
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//x:div[@class='p']//x:a[@href='notindex.html' and text()='Notindex']",
      ],
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-pages/index.html`]: [
        "//x:div[@class='p']//x:a[@href='https://ourbigbook.com/cirosantilli/notindex' and text()='Notindex']",
      ],
    },
  }
)
it('bordered caption descriptions use paragraph spacing in static and web styles', function () {
  this.timeout(10000)
  for (const file of ['ourbigbook.scss', 'web/style.scss']) {
    const css = require('sass').renderSync({
      file: path.join(__dirname, file),
      includePaths: [path.join(__dirname, 'node_modules'), path.dirname(__dirname)],
    }).css.toString()
    let found = false
    require('postcss').parse(css).walkRules(rule => {
      if (!rule.selectors.some(selector => /(?:^|\s)div\.description$/.test(selector))) return
      assert(rule.selectors.some(selector => /(?:^|\s)div\.p$/.test(selector)))
      const margins = {}
      rule.walkDecls(/^margin-(top|bottom)$/, declaration => { margins[declaration.prop] = declaration.value })
      assert(margins['margin-top'])
      assert.notStrictEqual(margins['margin-top'], '0')
      assert.strictEqual(margins['margin-top'], margins['margin-bottom'])
      found = true
    })
    assert(found, file)
  }
})

it('lib: bordered captions wrap leading inline text and lists below the title', async () => {
  for (const content of ['\\Image[media.png]', '\\Video[media.mp4]', '\\C[code]', '\\Q[quote]', '\\Table[\\Tr[\\Td[cell]]]', '\\M[x]']) {
    const extra = {}
    const html = await ourbigbook.convert(`${content}{title=Title}{description=For example:\n* One\n* Two\nAfter the list.}`, { body_only: true }, extra)
    assert.deepStrictEqual(extra.errors, [])
    assert_xpath("//*[@class='multiline']//x:div[@class='description' and text()='For example:']/x:div[@class='list']", html)
    assert_xpath("//x:div[@class='description' and text()='After the list.']", html)
  }
})

it('lib: media metadata follows inline descriptions but precedes block descriptions', async () => {
  for (const macro of ['Image', 'Video']) {
    for (const source of ['', '{source=https://example.com/source}']) {
      for (const description of ['', 'Inline \\b[description].', 'First paragraph.\n\nSecond paragraph.']) {
        const html = await ourbigbook.convert(`\\${macro}[media.${macro === 'Image' ? 'png' : 'mp4'}]{title=Media title}${source}{description=${description}}`, { body_only: true })
        const caption = html.match(/<figcaption>(.*?)<\/figcaption>/s)[1]
        const multiline = description.includes('\n\n')
        assert_xpath(`//x:figure[${multiline ? "@class='multiline'" : 'not(@class)'}]`, html)
        assert_xpath(`//x:figcaption[count(x:div[@class='description'])=${multiline ? 1 : 0}]`, html)
        for (const label of ['Source', 'Details']) {
          const expected = label === 'Source' ? !!source : macro === 'Image'
          const position = caption.indexOf(` ${label}</b></a>.`)
          assert.strictEqual(position !== -1, expected)
          if (expected) {
            assert(position > caption.indexOf('Media title'))
            if (description) {
              const descPosition = caption.indexOf(multiline ? 'First paragraph.' : 'description</b>')
              assert(multiline ? position < descPosition : position > descPosition, caption)
            }
          }
        }
        if (source && macro === 'Image') {
          assert(caption.includes(' Source</b></a>. <a'))
          assert(caption.indexOf(' Source</b>') < caption.indexOf(' Details</b>'))
        }
      }
    }
  }
})

for (const htmlXExtension of [false, true]) {
  assert_cli(`image: caption Details and Source links, htmlXExtension=${htmlXExtension}`, {
    args: ['.'],
    filesystem: {
      'ourbigbook.json': JSON.stringify({ htmlXExtension }),
      'index.bigb': '= Home\n\n\\Include[subdir/chapter]\n',
      'subdir/chapter.bigb': '= Chapter\n\n\\Image[plot.svg]{title=Plot}{source=https://example.com/source}{description=With source.}\n\n\\Image[plot.svg]{description=Without source.}\n\n\\Image[plot.svg]\n\n\\Image[https://example.com/external.svg]{title=Remote}\n\n\\Image[plot.svg]{external}{title=External}\n',
      'subdir/plot.svg': '<svg/>',
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/subdir/chapter.html`]: [
        "//x:figure[@id='image-plot']//x:a[@href='../-/raw/subdir/plot.svg']/x:img[@src='../-/raw/subdir/plot.svg']",
        `//x:figure[@id='image-plot']/x:figcaption/x:a[@href='../-/file/subdir/plot.svg${htmlXExtension ? '.html' : ''}']/x:b[text()=' Details']/x:span[@aria-hidden='true']`,
        "//x:figcaption//x:a[@href='https://example.com/source']/x:b[text()=' Source']/x:span[@aria-hidden='true' and text()='\u{f15c}']",
        "//x:figcaption/x:a[@href='https://example.com/source']/preceding-sibling::node()[1][self::text() and .='. With source. ']",
        "//x:figcaption/x:a[@href='https://example.com/source']/following-sibling::node()[1][self::text() and .='. ']/following-sibling::node()[1][self::x:a and x:b/text()=' Details']/following-sibling::node()[1][self::text() and .='.']",
        "//x:figcaption/x:a[x:b/text()=' Details']/preceding-sibling::node()[1][self::text() and .='Without source. ']",
        "//x:body[count(.//x:figcaption/x:a/x:b[contains(., 'Details')])=2]",
        '//x:body[count(.//x:figcaption)=4]',
      ],
    },
  })
}

assert_cli('file: previews show deduplicated Used by backlinks from images, videos and ordinary links', {
  args: ['.'],
  filesystem: {
    'index.bigb': '= Home\n\n\\Include[subdir/chapter]\n\\Include[other]\n',
    'subdir/chapter.bigb': '= Chapter\n{scope}\n\n== Solution\n\n\\Image[../images/plot.svg]\n\n\\Video[../movie.mp4]\n',
    'other.bigb': '= Other\n\n\\Image[/images/plot.svg]\n\nInline \\image[images/plot.svg].\n\n\\a[images/plot.svg]\n\n\\Image[https://example.com/external.svg]\n\n== Link only\n\n\\a[images/plot.svg]\n\n\\a[notes.txt]\n',
    'images/plot.svg': '<svg/>',
    'movie.mp4': 'video',
    'unused.svg': '<svg/>',
    'notes.txt': 'notes',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/-/file/images/plot.svg.html`]: [
      "//x:h2[@id='-/used-by']//x:a[contains(., 'Used by')]/x:span[@class='meta' and text()='(3)']",
      "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../../subdir/chapter.html#solution']",
      "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../../other.html']",
      "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../../other.html#link-only']",
    ],
    [`${TMP_DIRNAME}/html/-/file/movie.mp4.html`]: [
      "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../subdir/chapter.html#solution']",
    ],
    [`${TMP_DIRNAME}/html/-/file/notes.txt.html`]: [
      "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../other.html#link-only']",
    ],
  },
  assert_not_xpath: {
    [`${TMP_DIRNAME}/html/-/file/unused.svg.html`]: ["//x:h2[@id='-/used-by']"],
    [`${TMP_DIRNAME}/html/other.html`]: ["//x:h2[@id='-/used-by']"],
  },
})

assert_cli('file: authored media pages show Used by backlinks', {
  args: ['.', '--split-headers'],
  filesystem: {
    'index.bigb': '= Home\n\n== plot.svg\n{file}\n\nAuthored description.\n\n== Embedding\n\n\\Image[plot.svg]\n',
    'plot.svg': '<svg/>',
  },
  assert_xpath: {
    [`${TMP_DIRNAME}/html/-/file/plot.svg.html`]: [
      "//x:h2[@id='-/used-by']//x:a[contains(., 'Used by')]",
      "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../index.html#embedding']",
    ],
  },
})

for (const jobs of [1, 2]) {
  assert_cli(`file: metadata links show full scopes across files, jobs=${jobs}`, {
    args: ['.', '--jobs', String(jobs)],
    timeout: 15000,
    filesystem: {
      'index.bigb': '= Home\n\n\\Include[exam]\n\\Include[target]\n',
      'exam.bigb': '= Exams\n{scope}\n\n\\Include[exam/year]\n',
      'exam/year.bigb': '= 2017\n{scope}\n\n\\Include[year/paper]\n',
      'exam/year/paper.bigb': '= Paper \\b[1]\n{scope}\n\n== 9E\n{scope}\n\n=== Solution\n\n\\Image[/plot.png]\n\n</target>\n',
      'target.bigb': '= Target\n',
      'plot.png': 'image',
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/-/file/plot.png.html`]: [
        "//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../exam/year/paper.html#9e/solution' and normalize-space(.)='Exams / 2017 / Paper 1 / 9E / Solution']",
        "//x:ul[@data-ourbigbook-test='used-by']//x:a/x:b[text()='1']",
      ],
      [`${TMP_DIRNAME}/html/target.html`]: [
        "//x:ul[@data-ourbigbook-test='incoming-links']/x:li/x:a[@href='exam/year/paper.html#9e/solution' and normalize-space(.)='Exams / 2017 / Paper 1 / 9E / Solution']",
      ],
    },
    assert_not_xpath: {
      [`${TMP_DIRNAME}/html/-/file/plot.png.html`]: ["//x:ul[@data-ourbigbook-test='used-by']//x:a//x:a"],
    },
  })
}

for (const jobs of [1, 2]) {
  for (const remove of [false, true]) {
    assert_cli(`file: Used by refreshes unchanged media after ${remove ? 'removing' : 'adding'} an embedding, jobs=${jobs}`, {
      args: ['.', '--jobs', String(jobs)],
      timeout: 15000,
      filesystem: {
        'index.bigb': '= Home\n\n\\Include[chapter]\n',
        'chapter.bigb': '= Chapter\n\n' + (remove ? '\\Image[/plot.svg]\n' : 'No image yet.\n'),
        'plot.svg': '<svg/>',
      },
      pre_exec: [
        ['ourbigbook', ['.', '--jobs', String(jobs)]],
        { filesystem_update: { 'chapter.bigb': '= Chapter\n\n' + (remove ? 'No image now.\n' : '\\Image[/plot.svg]\n') } },
      ],
      [remove ? 'assert_not_xpath' : 'assert_xpath']: {
        [`${TMP_DIRNAME}/html/-/file/plot.svg.html`]: ["//x:ul[@data-ourbigbook-test='used-by']/x:li/x:a[@href='../../chapter.html']"],
      },
    })
  }
}

assert_cli('image dimensions: local providers, relative paths, previews and image-named directories', {
  args: ['-j', '1', 'project'],
  filesystem: {
    'project/ourbigbook.json': JSON.stringify({ 'media-providers': {
      local: { path: '../media' }, 'media-repo': { type: 'local', path: '../media2' },
    } }),
    'project/index.bigb': '= Home\n\n\\Include[subdir]\n',
    'project/subdir/index.bigb': '= Subdir\n\n\\Image[photo.svg]\n\n\\Image[photo.svg]{height=25}\n\n\\Image[photo.svg]{width=50}\n\n\\Image[other.svg]{provider=media-repo}\n\n\\a[/photos.png/]\n',
    'project/photos.png/notes.txt': 'Directory with an image extension',
    'media/subdir/photo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"/>',
    'media2/subdir/other.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"/>',
  },
  assert_xpath: {
    [`project/${TMP_DIRNAME}/html/subdir.html`]: [
      '//x:img[@width="120" and @height="80"]',
      '//x:img[@height="25" and not(@width)]',
      '//x:img[@width="50" and not(@height)]',
      '//x:img[@width="480" and @height="320"]',
    ],
    [`project/${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/subdir/photo.svg.html`]: [
      '//x:img[@width="120" and @height="80"]',
    ],
  },
})

assert_cli('file: _file auto-generation conversion image media provider works',
  {
    args: ['-S', 'project'],
    filesystem: {
      'project/myimg.png': `aaa`,
      'media/outside.png': `aaa`,
      'project/ourbigbook.json': `{
  "media-providers": {
    "github": {
      "default-for": ["image"],
      "title-from-src": false,
      "path": "../media",
      "remote": "ourbigbook/ourbigbook-media"
    }
  }
}`
    },
    assert_xpath: {
      [`project/${TMP_DIRNAME}/html/${ourbigbook.FILE_PREFIX}/myimg.png.html`]: [
        `//x:img[@src='../../${ourbigbook.RAW_PREFIX}/myimg.png']`,
      ],
    },
  },
)

it('VS Code excludes generated output from file discovery by default', function() {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'vscode/package.json')))
  // Markdown workspace symbols use file discovery, not watcher/search exclusions.
  // Match _out at any depth, including projects nested inside a workspace.
  assert.strictEqual(manifest.contributes.configurationDefaults['files.exclude']['**/_out'], true)
})

it('release authenticates before building or changing versions', function() {
  for (const scenario of ['login', 'whoami', 'authenticated']) {
    const root = path.join(testdir, `release-auth-${scenario}`)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    const manifest = '{"version":"0.9.49"}\n'
    fs.writeFileSync(path.join(root, 'package.json'), manifest)
    // Never contact npm or run any publishing/build commands in this test.
    fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync('calls.jsonl', JSON.stringify(args) + '\\n')
if (args[0] === process.env.RELEASE_AUTH_TEST_FAILURE) process.exit(1)
if (args[0] === 'login' || args[0] === 'whoami') process.exit(0)
process.exit(37)
`, { mode: 0o755 })
    const result = child_process.spawnSync('bash', [path.join(__dirname, 'release'), '-T', '0.9.50'], {
      cwd: root,
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, RELEASE_AUTH_TEST_FAILURE: scenario },
      encoding: 'utf8', timeout: 5000,
    })
    assert.strictEqual(result.status, scenario === 'authenticated' ? 37 : 1, result.stderr)
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const expected = [['login', '--auth-type=web', '--registry=https://registry.npmjs.org/']]
    if (scenario !== 'login') expected.push(['whoami', '--registry=https://registry.npmjs.org/'])
    if (scenario === 'authenticated') expected.push(['run', 'build-assets'])
    assert.deepStrictEqual(calls, expected)
    assert.strictEqual(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), manifest)
  }
})

it('release-vscode waits for npm visibility and resumes failed installs without another version bump', function() {
  this.timeout(15000)
  for (const scenario of ['delayed', 'unavailable', 'retry']) {
    const root = path.join(testdir, `release-vscode-${scenario}`)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.mkdirSync(path.join(root, 'vscode/node_modules'), { recursive: true })
    const manifestPath = path.join(root, 'vscode/package.json')
    const manifest = { version: '0.0.66', dependencies: { ourbigbook: '0.9.40' } }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '0.9.42' }, null, 2))
    const marker = path.join(root, 'vscode/node_modules/preserve')
    fs.writeFileSync(marker, '')
    fs.symlinkSync(path.join(__dirname, 'inc-version'), path.join(root, 'inc-version'))
    const statePath = path.join(root, 'state.json')
    fs.writeFileSync(statePath, JSON.stringify({
      failures: scenario === 'unavailable' ? 99 : 2,
      failInstall: scenario === 'retry',
      views: 0,
    }))
    // Exercise the actual release script, replacing external commands so tests
    // never publish, push, install dependencies, or wait for a real registry.
    const shim = path.join(bin, 'shim')
    fs.writeFileSync(shim, `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const root = process.env.RELEASE_TEST_DIR
const args = process.argv.slice(2)
const tool = path.basename(process.argv[1])
const statePath = path.join(root, 'state.json')
const state = JSON.parse(fs.readFileSync(statePath))
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({
  tool, args, cwd: process.cwd(),
  manifest: JSON.parse(fs.readFileSync(path.join(root, 'vscode/package.json'))),
  marker: fs.existsSync(path.join(root, 'vscode/node_modules/preserve')),
}) + '\\n')
if (tool === 'git' && args[0] === 'show') {
  console.log(JSON.stringify({ version: '0.0.66' }))
} else if (tool === 'npm' && args[0] === 'view') {
  state.views++
  fs.writeFileSync(statePath, JSON.stringify(state))
  if (state.views <= state.failures) process.exit(1)
  console.log('0.9.42')
} else if (tool === 'npm' && args[0] === 'install' && state.failInstall) {
  process.exit(1)
}
`, { mode: 0o755 })
    for (const tool of ['npm', 'npx', 'git', 'sleep']) fs.symlinkSync(shim, path.join(bin, tool))
    function run() {
      return child_process.spawnSync('bash', [path.join(__dirname, 'release-vscode')], {
        cwd: root,
        env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, RELEASE_TEST_DIR: root },
        encoding: 'utf8', timeout: 10000,
      })
    }
    const out = run()
    assert.strictEqual(out.status, scenario === 'delayed' ? 0 : 1, out.stdout + out.stderr)
    const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const views = calls().filter(call => call.tool === 'npm' && call.args[0] === 'view')
    assert.strictEqual(views.length, scenario === 'unavailable' ? 12 : 3)
    for (const call of views) {
      assert.deepStrictEqual(call.manifest, manifest)
      assert(call.marker)
      assert.strictEqual(call.cwd, path.join(root, 'vscode'))
      assert(call.args.includes('--prefer-online'))
      assert(call.args.includes('ourbigbook@0.9.42'))
    }
    if (scenario === 'unavailable') {
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(manifestPath)), manifest)
      assert(fs.existsSync(marker))
      assert(!calls().some(call => call.tool === 'npx' || call.args[0] === 'install' || call.args[0] === 'commit'))
      assert(out.stderr.includes('not available from the configured npm registry'))
    } else {
      assert.strictEqual(JSON.parse(fs.readFileSync(manifestPath)).version, '0.0.67')
      if (scenario === 'retry') {
        assert(!calls().some(call => call.tool === 'npx' || call.args[0] === 'commit'))
        fs.writeFileSync(statePath, JSON.stringify({ failures: 0, views: 0, failInstall: false }))
        const retried = run()
        assert.strictEqual(retried.status, 0, retried.stdout + retried.stderr)
      }
      const current = JSON.parse(fs.readFileSync(manifestPath))
      assert.strictEqual(current.version, '0.0.67')
      assert.strictEqual(current.dependencies.ourbigbook, '0.9.42')
      assert.strictEqual(calls().filter(call => call.tool === 'git' && call.args[0] === 'tag').length, 1)
      assert(calls().some(call => call.tool === 'npx' && call.args.join(' ') === 'vsce publish'))
      for (const call of calls().filter(call => call.tool === 'npm' && call.args[0] === 'install')) {
        assert(call.args.includes('--prefer-online'))
        assert(call.args.includes('--include=dev'))
      }
    }
  }
})

// CLI parallel directory conversion.
for (const jobs of ['0', '-1', '1.5', 'nope', '9007199254740992']) {
  assert_cli(`parallel: rejects invalid jobs ${jobs}`, {
    args: ['-j', jobs, '.'],
    assert_exit_status: 1,
    assert_stderr_contains: ['jobs must be a positive integer'],
  })
}

const parallelFilesystem = {
  'ourbigbook.json': JSON.stringify({ ignoreConvert: ['ignored\\.bigb'] }),
  'index.bigb': '= Home\n\n\\Include[chapter0]\n\\Include[chapter1]\n\\Include[chapter2]\n\\Include[chapter3]\n\\Include[markdown]\n',
  'chapter0.bigb': '= Chapter 0\n\n== Shared\n\n\\a[asset.txt]\n\n\\m[[\\testmacro + \\abs{x}]]\n',
  'chapter1.bigb': '= Chapter 1\n\n<Shared>\n',
  'chapter2.bigb': '= Chapter 2\n\n== About \\i[<chapter1>]\n',
  'chapter3.bigb': '= Chapter 3\n\n<chapter2>\n',
  'markdown.md': '# Markdown\n\nA **Markdown** paragraph.\n',
  'ignored.bigb': '\\not-a-macro',
  'ourbigbook.tex': '\\newcommand{\\testmacro}{x+y}\n',
  'asset.txt': 'An asset\n',
  'main.scss': 'body { color: red; }\n',
}

const parallelWebArgs = ['--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer']

describe('shared publish checkout', function () {
  this.timeout(30000)
  const targets = {
    web: [...parallelWebArgs, '-j', '2'],
    html: ['--publish', '--dry-run', '-j', '2'],
    md: ['--publish', '--publish-target', 'github-md', '--dry-run', '-j', '2'],
  }
  function fixture(name, subdir='') {
    const repository = path.join(testdir, 'shared-publish-' + name)
    const root = path.join(repository, subdir)
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, '.gitignore'), '_out/\n')
    fs.writeFileSync(path.join(root, 'ourbigbook.json'), JSON.stringify({
      target: { 'github-md': { publishRemoteUrl: 'git@github.com:ourbigbook/docs-md.git' } },
    }))
    fs.writeFileSync(path.join(root, 'index.bigb'), '= Home\n\n<child>{full}\n\n\\Include[chapter]\n')
    fs.writeFileSync(path.join(root, 'chapter.bigb'), '= Chapter\n\n== Child\n\nOriginal content.\n')
    for (const [cmd, args] of MAKE_GIT_REPO_PRE_EXEC) {
      const result = child_process.spawnSync(cmd, args, { cwd: repository, encoding: 'utf8' })
      assert.strictEqual(result.status, 0, result.stderr)
    }
    return root
  }
  function run(root, target, extra=[]) {
    const result = child_process.spawnSync(process.execPath, [path.join(__dirname, 'ourbigbook'), ...targets[target], ...extra],
      { cwd: root, encoding: 'utf8', timeout: 15000 })
    assert.strictEqual(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  async function ids(root, subdir='') {
    const db = await ourbigbook_nodejs_webpack_safe.createSequelize({
      storage: path.join(root, TMP_DIRNAME, 'publish', subdir, TMP_DIRNAME, 'db.sqlite3'), logging: false,
    }, {}, { sync: false })
    try { return await db.models.Id.findAll({ raw: true, order: [['id', 'ASC']] }) }
    finally { await db.close() }
  }
  let canonicalIds
  for (const order of [['web', 'html', 'md'], ['md', 'html', 'web']]) {
    it(`reuses extracted IDs in ${order.join(', ')} order`, async function () {
      const root = fixture(order.join('-'))
      run(root, order[0])
      const before = await ids(root)
      const extracted = before.map(row => [row.idid, row.ast_json]).sort((a, b) => a[0].localeCompare(b[0]))
      if (canonicalIds) assert.deepStrictEqual(extracted, canonicalIds, 'extraction must not depend on the first target')
      canonicalIds = extracted
      for (const target of order.slice(1)) {
        const stdout = run(root, target)
        assert.match(stdout, /extract_ids: .*index\.bigb \(skipped by timestamp\)/)
        assert.match(stdout, /extract_ids: .*chapter\.bigb \(skipped by timestamp\)/)
        assert.deepStrictEqual(await ids(root), before, target)
      }
      const out = path.join(root, TMP_DIRNAME, 'publish', TMP_DIRNAME)
      const html = fs.readFileSync(path.join(out, 'github-pages/index.html'), 'utf8')
      assert_xpath("//x:a[@href='chapter#child']", html, { count: 2 })
      assert(fs.readFileSync(path.join(out, 'github-md/README.md'), 'utf8').includes('chapter.md#child'))
      const prepared = fs.readFileSync(path.join(out, 'web/child.bigb'), 'utf8')
      assert(prepared.includes('Original content.'))
      const again = run(root, 'web')
      assert(again.includes('render: chapter.bigb (skipped by timestamp)'), again)
      assert(!fs.existsSync(path.join(root, TMP_DIRNAME, 'web-publish')))

      // Refresh source and extraction options, and remove stale target output.
      fs.writeFileSync(path.join(root, 'chapter.bigb'), '= Chapter\n\n== Child\n\nNew content.\n')
      const configPath = path.join(root, 'ourbigbook.json')
      const config = JSON.parse(fs.readFileSync(configPath))
      config.h = { splitDefault: true }
      fs.writeFileSync(configPath, JSON.stringify(config))
      child_process.execFileSync('git', ['add', '.'], { cwd: root })
      child_process.execFileSync('git', ['commit', '-m', 'Change source and defaults'], { cwd: root })
      fs.writeFileSync(path.join(out, 'github-pages/stale.html'), 'stale')
      const changed = run(root, 'html')
      assert.doesNotMatch(changed, /extract_ids: .*chapter\.bigb \(skipped by timestamp\)/)
      assert(!fs.existsSync(path.join(out, 'github-pages/stale.html')))
      assert(fs.readFileSync(path.join(out, 'github-pages/child.html'), 'utf8').includes('New content.'))
      assert.notDeepStrictEqual(await ids(root), before)
      run(root, 'web')
      assert(fs.readFileSync(path.join(out, 'web/child.bigb'), 'utf8').includes('New content.'))
      fs.writeFileSync(path.join(root, 'index.bigb'), '= Home\n\nRemaining content.\n')
      child_process.execFileSync('git', ['rm', 'chapter.bigb'], { cwd: root })
      child_process.execFileSync('git', ['add', '.'], { cwd: root })
      child_process.execFileSync('git', ['commit', '-m', 'Remove chapter'], { cwd: root })
      run(root, 'html')
      assert(!(await ids(root)).some(row => row.idid === 'child'))
      assert(!fs.existsSync(path.join(out, 'github-pages/child.html')))
    })
  }
  it('shares the same database for a project below the Git root', async function () {
    const root = fixture('subdirectory', 'docs')
    run(root, 'web')
    const before = await ids(root, 'docs')
    for (const target of ['html', 'md']) {
      assert.match(run(root, target), /extract_ids: .*chapter\.bigb \(skipped by timestamp\)/)
      assert.deepStrictEqual(await ids(root, 'docs'), before)
    }
  })
  it('keeps the shared database when Web preparation uses --outdir', async function () {
    const root = fixture('custom-output')
    run(root, 'web', ['--outdir', '_out/custom-web'])
    const before = await ids(root)
    assert(!fs.existsSync(path.join(root, TMP_DIRNAME, 'custom-web', TMP_DIRNAME, 'db.sqlite3')))
    assert.match(run(root, 'html'), /extract_ids: .*chapter\.bigb \(skipped by timestamp\)/)
    assert.deepStrictEqual(await ids(root), before)
    run(root, 'web')
    assert(fs.readFileSync(path.join(root, TMP_DIRNAME, 'publish', TMP_DIRNAME, 'web/child.bigb'), 'utf8')
      .includes('Original content.'))
  })
  it('rejects overlapping Web/static publishes and releases the lock after SIGKILL', async function () {
    const root = fixture('lock')
    const shim = path.join(testdir, 'shared-publish-lock-shim.js')
    fs.writeFileSync(shim, `
const { WebApi } = require(${JSON.stringify(path.join(__dirname, 'web_api'))})
WebApi.prototype.req = async () => {
  console.log('PUBLISH LOCK HELD')
  await new Promise(() => setInterval(() => {}, 1000))
}
`)
    const worker = child_process.spawn(process.execPath, ['-r', shim, path.join(__dirname, 'ourbigbook'),
      '--web-watch', '--web-user', 'asdf', '--web-password', 'unused'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = new Promise(resolve => worker.once('exit', resolve))
    try {
      await new Promise((resolve, reject) => {
        let output = ''
        const timeout = setTimeout(() => reject(new Error('publish did not acquire lock: ' + output)), 10000)
        worker.once('exit', () => { clearTimeout(timeout); reject(new Error('publish exited: ' + output)) })
        worker.stderr.on('data', chunk => { output += chunk })
        worker.stdout.on('data', chunk => {
          output += chunk
          if (output.includes('PUBLISH LOCK HELD')) { clearTimeout(timeout); resolve() }
        })
      })
      const checkout = path.join(root, TMP_DIRNAME, 'publish')
      const before = fs.statSync(path.join(checkout, 'index.bigb')).mtimeMs
      for (const target of ['html', 'md', 'web']) {
        const result = child_process.spawnSync(process.execPath, [path.join(__dirname, 'ourbigbook'), ...targets[target]],
          { cwd: root, encoding: 'utf8', timeout: 10000 })
        assert.strictEqual(result.status, 1, result.stdout + result.stderr)
        assert(result.stderr.includes('another publish is running'), result.stderr)
        assert.strictEqual(fs.statSync(path.join(checkout, 'index.bigb')).mtimeMs, before)
      }
    } finally {
      worker.kill('SIGKILL')
      await exited
    }
    run(root, 'web')
    run(root, 'html')
  })
})

assert_cli('web preparation cache survives HTML and Markdown publishes', {
  args: [...parallelWebArgs, '-j', '1', '.'],
  timeout: 30000,
  filesystem: {
    '.gitignore': '_out/\n',
    'ourbigbook.json': JSON.stringify({
      target: { 'github-md': { publishRemoteUrl: 'git@github.com:ourbigbook/docs-md.git' } },
    }),
    'index.bigb': '= Home\n\n\\Include[chapter]\n',
    'chapter.bigb': '= Chapter\n\nCommitted content.\n',
  },
  pre_exec: [
    ...MAKE_GIT_REPO_PRE_EXEC,
    ['ourbigbook', [...parallelWebArgs, '-j', '1', '.']],
    ['node', ['-e', `
      const fs = require('fs')
      const crypto = require('crypto')
      const root = '${TMP_DIRNAME}/publish/${TMP_DIRNAME}'
      const files = ['web/web.sqlite3', 'web/index.bigb', 'web/chapter.bigb']
      const snapshot = Object.fromEntries(files.map(file => [file, {
        hash: crypto.createHash('sha256').update(fs.readFileSync(root + '/' + file)).digest('hex'),
        mtime: fs.statSync(root + '/' + file).mtimeMs,
      }]))
      fs.writeFileSync('${TMP_DIRNAME}/web-cache-before.json', JSON.stringify(snapshot))
    `]],
    ['ourbigbook', ['--publish', '--dry-run', '-j', '1']],
    ['ourbigbook', ['--publish', '--publish-target', 'github-md', '--dry-run', '-j', '1']],
    ['node', ['-e', `
      const fs = require('fs')
      const assert = require('assert')
      const crypto = require('crypto')
      const root = '${TMP_DIRNAME}/publish/${TMP_DIRNAME}'
      const snapshot = JSON.parse(fs.readFileSync('${TMP_DIRNAME}/web-cache-before.json'))
      for (const [file, before] of Object.entries(snapshot)) {
        assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(root + '/' + file)).digest('hex'), before.hash, file)
        assert.strictEqual(fs.statSync(root + '/' + file).mtimeMs, before.mtime, file)
      }
    `]],
  ],
  assert_stdout_contains: [
    'extract_ids: index.bigb (skipped by timestamp)',
    'extract_ids: chapter.bigb (skipped by timestamp)',
    'render: index.bigb (skipped by timestamp)',
    'render: chapter.bigb (skipped by timestamp)',
  ],
  assert_contains: {
    [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/web/chapter.bigb`]: ['Committed content.'],
    [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/github-md/chapter.md`]: ['Committed content.'],
  },
})

describe('web login storage', function () {
  it('keeps accounts separate and writes private files without exposing malformed tokens', function () {
    const filename = path.join(testdir, 'auth-store', 'auth.json')
    const save = (host, username, token) => ourbigbook_nodejs.saveWebAuthLogin(filename,
      { host, username, token, defaultUsernameForHost: true })
    save('one.example', 'alice', 'first')
    save('two.example', 'alice', 'second')
    save('one.example', 'bob', 'third')
    save('one.example', 'bob', 'renewed')
    const rows = ourbigbook_nodejs.readWebAuth(filename)
    assert.strictEqual(rows.length, 3)
    assert.strictEqual(rows.find(row => row.host === 'one.example' && row.username === 'alice').defaultUsernameForHost, false)
    assert.strictEqual(rows.find(row => row.host === 'two.example').defaultUsernameForHost, true)
    assert.strictEqual(rows.find(row => row.username === 'bob').token, 'renewed')
    assert.strictEqual(fs.statSync(filename).mode & 0o777, 0o600)
    assert.deepStrictEqual(fs.readdirSync(path.dirname(filename)), ['auth.json'])
    fs.writeFileSync(filename, '{"secret-token-fragment')
    assert.throws(() => ourbigbook_nodejs.readWebAuth(filename), error =>
      error.message === `Invalid web login file: ${filename}`)
  })

  for (const git of [false, true]) {
    it(`reuses CLI logins across runs and publish cleanup (git=${git})`, async function () {
      this.timeout(30000)
      const root = path.join(testdir, `web-auth-${git}`)
      fs.mkdirSync(root, { recursive: true })
      fs.writeFileSync(path.join(root, 'ourbigbook.json'), '{}')
      fs.writeFileSync(path.join(root, 'index.bigb'), '= Home\n')
      const shim = path.join(testdir, `web-auth-shim-${git}.js`)
      // Exercise the real CLI, replacing only HTTP; never publish or contact a server.
      fs.writeFileSync(shim, `
const { WebApi } = require(${JSON.stringify(path.join(__dirname, 'web_api'))})
WebApi.prototype.req = async function(method, path, opts={}) {
  if (path === 'login') {
    console.log('TEST LOGIN ' + opts.body.user.username)
    return { status: 200, data: { user: { token: 'fixture-token-' + opts.body.user.username } } }
  }
  if (path === 'min') return { status: 200, data: { loggedIn: this.opts.getToken().startsWith('fixture-token-') } }
  if (path === 'articles/bulk/build') return { status: 200, data: { build: null, job: null, tree: null } }
  if (path === 'articles/bulk/build/cancel') return { status: 202, data: { message: 'cancelled' } }
  throw new Error('Unexpected test HTTP request: ' + method + ' ' + path)
}
`)
      if (git) {
        for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial'],
          ['remote', 'add', 'origin', 'https://github.com/ourbigbook/ourbigbook-generate']]) {
          const result = child_process.spawnSync('git', args, { cwd: root, encoding: 'utf8' })
          assert.strictEqual(result.status, 0, result.stderr)
        }
      }
      function run(args) {
        const result = child_process.spawnSync(process.execPath,
          ['--max-old-space-size=256', '-r', shim, path.join(__dirname, 'ourbigbook'), ...args],
          { cwd: root, encoding: 'utf8', timeout: 15000 })
        assert.strictEqual(result.status, 0, result.stdout + result.stderr)
        return result.stdout
      }
      assert(run(['--web-watch', '--web-user', 'alice', '--web-password', 'not-stored']).includes('TEST LOGIN alice'))
      const auth = path.join(root, TMP_DIRNAME, 'auth.json')
      assert.strictEqual(fs.statSync(auth).mode & 0o777, 0o600)
      assert(!fs.readFileSync(auth, 'utf8').includes('not-stored'))
      const storage = path.join(root, TMP_DIRNAME, ...(git ? ['publish', TMP_DIRNAME] : []), 'db.sqlite3')
      const db = await ourbigbook_nodejs_webpack_safe.createSequelize({ storage, logging: false })
      try {
        assert.strictEqual(await db.models.Cli.count(), 0, 'new logins are not stored in the conversion DB')
        await db.models.Cli.create({ host: 'ourbigbook.com', username: 'legacy', token: 'fixture-token-legacy', defaultUsernameForHost: true })
      } finally { await db.close() }
      assert(!run(['--web-watch', '--web-user', 'legacy']).includes('TEST LOGIN'))
      assert(ourbigbook_nodejs.readWebAuth(auth).some(row => row.username === 'legacy'))
      const afterMigration = await ourbigbook_nodejs_webpack_safe.createSequelize({ storage, logging: false })
      try { assert.strictEqual(await afterMigration.models.Cli.count(), 0) } finally { await afterMigration.close() }
      if (git) {
        const before = fs.readFileSync(auth, 'utf8')
        run(['--publish', '--publish-target', 'local', '--dry-run', '-j', '1'])
        assert.strictEqual(fs.readFileSync(auth, 'utf8'), before)
        assert(!fs.existsSync(path.join(root, TMP_DIRNAME, 'publish', TMP_DIRNAME, 'auth.json')))
      }
      const watched = run(['--web-watch'])
      assert(watched.includes('Using previous username: legacy'))
      assert(!watched.includes('TEST LOGIN'))
      const cancelled = run(['--web-cancel-build', '--web-user', 'alice'])
      assert(!cancelled.includes('TEST LOGIN'))
      assert(cancelled.includes('cancelled'))
      const logins = ourbigbook_nodejs.readWebAuth(auth)
      const alice = logins.find(row => row.username === 'alice')
      ourbigbook_nodejs.saveWebAuthLogin(auth, { ...alice, token: 'expired' })
      assert(run(['--web-watch', '--web-user', 'alice', '--web-password', 'not-stored']).includes('TEST LOGIN alice'))
      assert(!run(['--web-watch']).includes('TEST LOGIN'))
      const beforeDry = fs.readFileSync(auth, 'utf8')
      const dry = run(['--web', '--web-dry', '--web-user', 'alice', '--web-password', 'not-stored', '-j', '1'])
      assert(!dry.includes('TEST LOGIN'))
      assert.strictEqual(fs.readFileSync(auth, 'utf8'), beforeDry, 'dry runs leave saved logins untouched')
    })
  }
})

assert_cli('web local media provider preserves file-relative paths when splitting scoped headers', {
  args: [...parallelWebArgs, '.'],
  filesystem: relativeLocalMediaFilesystem,
  pre_exec: MAKE_GIT_REPO_PRE_EXEC,
  assert_contains: {
    [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/web/subdir/paper/question/solution.bigb`]: [
      '\\Image[/subdir/figure.svg]', '\\Image[/figure.svg]', '\\Image[/shared.svg]',
      '\\Image[/subdir/legacy.svg]', '\\Image[/subdir/figure \\[1\\].svg]', '\\Video[/subdir/video.mp4]',
    ],
  },
})

for (const web of [false, true]) {
assert_cli(`local media provider reports missing file-relative images cleanly (${web ? 'web' : 'static'})`, {
  args: web ? [...parallelWebArgs, '.'] : ['.'],
  filesystem: {
    'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '-/media' } } }),
    'index.bigb': '= Home\n\n\\Include[subdir/paper]\n',
    'subdir/paper.bigb': '= Paper\n\n\\Image[missing.svg]\n',
    '-/media/other.svg': '<svg/>',
  },
  assert_exit_status: 1,
  assert_stderr_contains: ['link to file that does not exist: "-/media/subdir/missing.svg"'],
})
}

for (const mediaPath of ['_media', '-/media']) {
assert_cli(`web local media root-relative paths match local builds (${mediaPath === '_media' ? 'ignored directory' : 'reserved namespace'})`, {
  args: [...parallelWebArgs, '.'],
  filesystem: {
    '.gitignore': '_out/\n',
    'ourbigbook.json': JSON.stringify({
      ignoreConvert: [mediaPath],
      'media-providers': { local: { path: mediaPath, 'default-for': ['image'] } },
    }),
    'index.bigb': '= Home\n\n\\Include[subdir/paper]\n',
    'subdir/paper.bigb': '= Paper\n{scope}\n\n== Question\n{scope}\n\n=== Solution\n\n\\Image[/nested/diagram.svg]\n\n\\Image[nested/diagram.svg]\n',
    [`${mediaPath}/nested/diagram.svg`]: '<svg/>',
    [`${mediaPath}/.gitignore`]: 'ignored.svg\n',
    [`${mediaPath}/.gitattributes`]: '*.svg text\n',
    [`${mediaPath}/.gitmodules`]: '',
  },
  pre_exec: [...MAKE_GIT_REPO_PRE_EXEC, ['ourbigbook', ['.']]],
  assert_xpath: {
    [`${TMP_DIRNAME}/html/subdir/paper.html`]: [
      `(//x:img[@src='../../../${mediaPath}/nested/diagram.svg'])[1]`,
      `(//x:img[@src='../../../${mediaPath}/nested/diagram.svg'])[2]`,
    ],
  },
  assert_contains: {
    [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/web/subdir/paper/question/solution.bigb`]: ['\\Image[/nested/diagram.svg]\n\n\\Image[/nested/diagram.svg]'],
  },
  assert_stdout_contains: [/web_upload: \d+: nested\/diagram\.svg /],
  assert_stdout_not_contains: ['media/nested/diagram.svg'],
})
}

for (const input of ['.', 'index.bigb']) {
for (const [kind, files, collision] of [
  ['same file', { 'diagram.svg': 'source', '-/media/diagram.svg': 'media' }, 'diagram.svg'],
  ['article source', { '-/media/index.bigb': 'media' }, 'index.bigb'],
  ['media file over source directory', { 'images/source.txt': 'source', '-/media/images': 'media' }, 'images'],
  ['media directory over source file', { 'images': 'source', '-/media/images/diagram.svg': 'media' }, 'images'],
]) {
assert_cli(`web local media rejects root merge collisions (${kind}, ${input === '.' ? 'full' : 'partial'})`, {
  args: [...parallelWebArgs, input],
  filesystem: {
    'ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '-/media' } } }),
    'index.bigb': '= Home\n',
    ...files,
  },
  assert_exit_status: 1,
  assert_stderr_contains: [`media upload path collision: ${collision}`],
  assert_stdout_not_contains: ['web_upload:', 'web_unlist_upload:'],
})
}
}

for (const input of ['.', 'index.bigb']) {
assert_cli(`web committed snapshot ignores working tree changes (${input})`, {
  args: [...parallelWebArgs, input],
  filesystem: {
    'ourbigbook.json': '{}',
    'index.bigb': '= Committed title\n\nCommitted content.\n',
    'asset.txt': 'committed asset',
  },
  pre_exec: [
    ...MAKE_GIT_REPO_PRE_EXEC,
    { filesystem_update: {
      'index.bigb': '= Dirty title\n\n\\UnknownMacro\n',
      'ourbigbook.json': 'invalid dirty JSON',
      'untracked.bigb': '\\UnknownMacro',
      'asset.txt': 'dirty asset',
    } },
  ],
  assert_stdout_contains: ['Web upload uses committed source:'],
  assert_contains: {
    [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/web/index.bigb`]: ['Committed title', 'Committed content.'],
    [`${TMP_DIRNAME}/publish/asset.txt`]: ['committed asset'],
    'index.bigb': ['Dirty title'],
  },
  assert_not_exists: [`${TMP_DIRNAME}/web`, `${TMP_DIRNAME}/publish/untracked.bigb`],
})
}

assert_cli('web committed snapshot refreshes HEAD and preserves cache', {
  args: [...parallelWebArgs, '--web-user', 'second-user', '.'],
  filesystem: { 'ourbigbook.json': '{}', 'index.bigb': '= First commit\n' },
  pre_exec: [
    ...MAKE_GIT_REPO_PRE_EXEC,
    ['ourbigbook', [...parallelWebArgs, '.']],
    { filesystem_update: {
      'index.bigb': '= Second commit\n',
      [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/keep-cache`]: 'keep me',
      [`${TMP_DIRNAME}/publish/stale.bigb`]: '\\UnknownMacro',
    } },
    ['git', ['add', 'index.bigb']],
    ['git', ['commit', '-m', 'second']],
  ],
  assert_contains: {
    [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/web/index.bigb`]: ['Second commit'],
    [`${TMP_DIRNAME}/publish/${TMP_DIRNAME}/keep-cache`]: ['keep me'],
  },
  assert_not_exists: [`${TMP_DIRNAME}/publish/stale.bigb`],
})

assert_cli('web committed snapshot includes committed external local media', {
  args: [...parallelWebArgs, '.'],
  cwd: 'wiki',
  filesystem: {
    'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '../wiki-media' } } }),
    'wiki/index.bigb': '= Home\n\n\\Image[diagram.svg]\n',
    'wiki-media/diagram.svg': '<svg/>',
  },
  pre_exec: [
    ['git', ['-C', '../wiki-media', 'init']],
    ['git', ['-C', '../wiki-media', 'add', '.']],
    ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
    ...MAKE_GIT_REPO_PRE_EXEC,
    { filesystem_update: { 'wiki-media/untracked.svg': '<svg/>', 'wiki-media/diagram.svg': 'dirty media' } },
  ],
  assert_contains: {
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/web/index.bigb`]: ['\\Image[/diagram.svg]'],
  },
  assert_stdout_contains: [/web_upload: \d+: diagram\.svg /],
  assert_stdout_not_contains: ['untracked.svg'],
})

assert_cli('web committed snapshot uses pinned media submodule', {
  args: [...parallelWebArgs, '.'],
  cwd: 'wiki',
  env: { GIT_ALLOW_PROTOCOL: 'file' },
  filesystem: {
    'wiki/ourbigbook.json': JSON.stringify({ 'media-providers': { local: { path: '-/media' } } }),
    'wiki/index.bigb': '= Home\n\n\\Image[diagram.svg]\n',
    'wiki/-/placeholder': '',
    'wiki-media/diagram.svg': '<svg/>',
  },
  pre_exec: [
    ['git', ['-C', '../wiki-media', 'init']],
    ['git', ['-C', '../wiki-media', 'add', '.']],
    ['git', ['-C', '../wiki-media', 'commit', '-m', 'media']],
    ['git', ['init']],
    ['git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', '../wiki-media', 'media']],
    ['git', ['mv', '--', 'media', '-/media']],
    ['git', ['add', '.']],
    ['git', ['commit', '-m', 'source']],
    { filesystem_update: { 'wiki/-/media/diagram.svg': '<svg>pinned</svg>' } },
    ['git', ['-C', '-/media', 'add', '.']],
    ['git', ['-C', '-/media', 'commit', '-m', 'unpushed pinned media']],
    ['git', ['add', '--', '-/media']],
    ['git', ['commit', '-m', 'pin media']],
    { filesystem_update: { 'wiki/-/media/diagram.svg': 'newer unpinned media' } },
    ['git', ['-C', '-/media', 'add', '.']],
    ['git', ['-C', '-/media', 'commit', '-m', 'unpinned']],
  ],
  assert_contains: {
    [`wiki/${TMP_DIRNAME}/publish/-/media/diagram.svg`]: ['<svg>pinned</svg>'],
    [`wiki/${TMP_DIRNAME}/publish/${TMP_DIRNAME}/web/index.bigb`]: ['\\Image[/diagram.svg]'],
  },
  assert_stdout_contains: [/web_upload: \d+: diagram\.svg /],
})

for (const option of ['--web-watch', '--web-individual-upload']) {
  assert_cli(`web-no-watch rejects ${option}`, {
    args: ['--web-no-watch', option],
    assert_exit_status: 1,
    assert_stderr_contains: [`--web-no-watch cannot be combined with ${option}`],
  })
}

assert_cli('web-no-watch implies web', {
  args: ['--web-no-watch', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer'],
  filesystem: { 'index.bigb': '= Home\n' },
  assert_stdout_contains: ['web_extract: would queue 1 articles'],
})

const webStartIdFilesystem = {
  'index.bigb': `= Home

== First

=== First child

=== First leaf

== Second

=== Second child
`,
}

const webIncludeFilesystem = {
  'index.bigb': `= Home

\\Include[chapter]
`,
  'chapter.bigb': `= Chapter

\\Include[section-a]

\\Include[section-b]
`,
  'section-a.bigb': `= Section A
`,
  'section-b.bigb': `= Section B
`,
}

assert_cli('web upload preserves parents across Include file boundaries', {
  args: [
    '--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer', '.',
  ],
  filesystem: webIncludeFilesystem,
  assert_stderr_contains: [
    'web_upload_tree: "chapter" parent="" previous=undefined',
    'web_upload_tree: "section-a" parent="chapter" previous=undefined',
    'web_upload_tree: "section-b" parent="chapter" previous="section-a"',
  ],
})

assert_cli('web-id preserves parent and previous sibling across Include file boundaries', {
  args: [
    '--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer',
    '--web-id', 'section-b', '.',
  ],
  filesystem: webIncludeFilesystem,
  assert_stderr_contains: [
    'web_upload_tree: "section-b" parent="chapter" previous="section-a"',
  ],
})

assert_cli('web-start-id resumes both article passes inclusively', {
  args: [
    '-S', '--web', '--web-individual-upload', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer',
    '--web-start-id', 'second-child', '.',
  ],
  filesystem: webStartIdFilesystem,
  assert_stdout_contains: [
    /^web_extract_ids: 0: Home /m,
    /^web_extract_ids: 1: First /m,
    /^web_extract_ids: 2: Second /m,
    /^web_extract_ids: 3: Second child /m,
    /^web_render: 0: Second child /m,
  ],
  assert_stdout_not_contains: [
    /^web_(?:extract_ids|render): \d+: (?:First child|First leaf) \(/m,
    /^web_render: \d+: (?:Home|First|Second) \(/m,
  ],
})

assert_cli('web-start-id rejects an ID outside the upload tree', {
  args: [
    '-S', '--web', '--web-dry', '--web-user', 'asdf', '--web-password', 'qwer',
    '--web-start-id', 'missing', '.',
  ],
  filesystem: webStartIdFilesystem,
  assert_exit_status: 1,
  assert_stderr_contains: ['--web-start-id ID not found in the upload tree: "missing"'],
})

it('cli: Web preparation and upload ordering avoid hydrating descendant ASTs', function() {
  this.timeout(20000)
  for (const jobs of [1, 2]) {
    const root = path.join(testdir, `web-no-descendant-asts-${jobs}`)
    fs.mkdirSync(root, { recursive: true })
    update_filesystem({
      ...webIncludeFilesystem,
      'ourbigbook.json': '{}',
      'check-tree-fetch.js': `
const assert = require('assert')
const { SqlDbProvider } = require(${JSON.stringify(path.join(__dirname, 'nodejs_webpack_safe'))})
const fetch = SqlDbProvider.prototype.fetch_header_tree_ids
SqlDbProvider.prototype.fetch_header_tree_ids = async function(ids, opts) {
  assert(opts && opts.idAttrs, 'Web preparation must not hydrate the full descendant tree')
  const rows = await fetch.call(this, ids, opts)
  assert(rows.every(row => !('ast_json' in row)), 'Upload ordering only needs tree edges')
  return rows
}
`,
    }, root)
    const out = child_process.spawnSync(process.execPath, [
      '--require', path.join(root, 'check-tree-fetch.js'),
      path.join(__dirname, 'ourbigbook'), '-j', String(jobs), '.', ...parallelWebArgs,
    ], { cwd: root, encoding: 'utf8', timeout: 15000 })
    assert.strictEqual(out.status, 0, out.stdout + out.stderr)
    assert(out.stdout.includes('web_render:'), out.stdout)
  }
})

for (const web of [false, true]) {
if (!ourbigbook_nodejs_front.postgres) it(`cli: parallel and serial ${web ? 'Web' : 'HTML'} builds have identical output and database contents`, async function() {
  this.timeout(30000)
  const roots = ['serial', 'parallel'].map(name => path.join(testdir, `parallel-equivalence-${web}`, name))
  for (const root of roots) {
    fs.mkdirSync(root, { recursive: true })
    update_filesystem(parallelFilesystem, root)
  }
  function build(i, extraArgs=[]) {
    const out = child_process.spawnSync(process.execPath, [
      path.join(__dirname, 'ourbigbook'), '-j', i === 0 ? '1' : '3', '-S', ...extraArgs, '.',
      ...(web ? parallelWebArgs : []),
    ], { cwd: roots[i], encoding: 'utf8', timeout: 15000 })
    assert.strictEqual(out.status, 0, out.stdout + out.stderr)
    assert(!out.stderr.includes('SQLITE_BUSY'), out.stderr)
    return out.stdout
  }
  function outputFiles(root, dir=path.join(TMP_DIRNAME, web ? 'web' : 'html')) {
    const ret = {}
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name)
      if (entry.isDirectory()) Object.assign(ret, outputFiles(root, rel))
      else if (!entry.name.startsWith('web.sqlite3')) {
        // This private invalidation marker includes extraction timestamps,
        // which necessarily differ between independent builds.
        ret[rel] = fs.readFileSync(path.join(root, rel), 'utf8').replace(/<!--ourbigbook-file-usage-v\d+:[a-f0-9]+-->/g, '')
      }
    }
    return ret
  }
  async function database(root, webCache=false) {
    const sequelize = await ourbigbook_nodejs_webpack_safe.createSequelize({
      storage: path.join(root, TMP_DIRNAME, ...(webCache ? ['web', 'web.sqlite3'] : ['db.sqlite3'])), logging: false,
    }, {}, { sync: false })
    try {
      assert.deepStrictEqual((await sequelize.query('PRAGMA integrity_check'))[0], [{ integrity_check: 'ok' }])
      const queries = webCache ? [
        'SELECT "idid", "title", "body", "inpath", "parentId", "source", "definedAt" FROM "Articles" ORDER BY "idid"',
        'SELECT "idid", "uniqueHack" FROM "IndexIds"',
      ] : [
        'SELECT "idid", "macro_name", "toplevel_id", "ast_json" FROM "Id" ORDER BY "idid"',
        'SELECT r."from_id", r."to_id", r."type", r."defined_at_line", r."defined_at_col", r."inflected", f."path" FROM "Ref" r JOIN "File" f ON r."defined_at" = f."id" ORDER BY 1, 2, 3, 4, 5, 6, 7',
        'SELECT i."idid", a."to", a."defined_at_line", a."defined_at_col", f."path" FROM "ARef" a JOIN "Id" i ON a."from" = i."id" JOIN "File" f ON a."defined_at" = f."id" ORDER BY 1, 2, 3, 4, 5',
        'SELECT f."path", f."toplevel_id", r."type", r."outdated" FROM "File" f JOIN "Render" r ON r."fileId" = f."id" ORDER BY 1, 3',
      ]
      return await Promise.all(queries.map(async sql => (await sequelize.query(sql))[0]))
    } finally {
      await sequelize.close()
    }
  }
  async function compare() {
    assert.deepStrictEqual(outputFiles(roots[1]), outputFiles(roots[0]))
    assert.deepStrictEqual(await database(roots[1]), await database(roots[0]))
    if (web) assert.deepStrictEqual(await database(roots[1], true), await database(roots[0], true))
  }
  const serialLog = build(0)
  const log = build(1)
  assert(!/^check_db$/m.test(log), log)
  assert(!/files to check, \d+ cached/.test(log), log)
  assert(log.lastIndexOf('\nextract_ids:') < log.indexOf('\ncheck_db:'))
  assert(log.indexOf('\nrender:') > log.indexOf('check_db:'))
  if (web) {
    const uploadLog = text => text.split('\n').filter(line => line.startsWith('web_') && !line.includes('finished in'))
    assert.deepStrictEqual(uploadLog(log), uploadLog(serialLog))
    assert(log.lastIndexOf('\nrender:') < log.indexOf('\nweb_'))
    assert(log.lastIndexOf('\nweb_extract_ids:') < log.indexOf('\nweb_render:'))
  }
  await compare()
  // Cached builds skip conversion and retain exactly the same rendered output.
  for (const i of [0, 1]) {
    const cached = build(i)
    assert(cached.includes('extract_ids: chapter0.bigb (skipped by timestamp)'))
    assert(cached.includes('render: chapter0.bigb (skipped by timestamp)'))
    assert.strictEqual((cached.match(/^check_db: .* \(cached; finished in \d+ ms\)$/gm) || []).length, 6, cached)
    assert(!/files to check, \d+ cached/.test(cached), cached)
    assert(!/^check_db$/m.test(cached), cached)
  }
  await compare()
  // A body-only edit re-extracts one file, including in a worker, but leaves
  // the other five files' successful reference checks reusable.
  for (const root of roots) {
    update_filesystem({ 'chapter1.bigb': parallelFilesystem['chapter1.bigb'] + '\nAnother <Shared> link.\n' }, root)
  }
  for (const i of [0, 1]) {
    const edited = build(i)
    assert.strictEqual((edited.match(/^check_db: .* \(cached; finished in \d+ ms\)$/gm) || []).length, 5, edited)
    assert(/^check_db: chapter1.bigb \(finished in \d+ ms\)$/m.test(edited), edited)
  }
  await compare()
  // Move an ID between files, and remove a file and its Include. All extraction
  // must finish before checking references or rendering with the new ownership.
  for (const root of roots) {
    update_filesystem({
      'index.bigb': parallelFilesystem['index.bigb'].replace('\\Include[chapter3]\n', ''),
      'chapter0.bigb': '= Chapter 0\n\n<Shared>\n',
      'chapter1.bigb': '= Chapter 1\n\n== Shared\n\n\\a[asset.txt]\n',
    }, root)
    fs.unlinkSync(path.join(root, 'chapter3.bigb'))
  }
  build(0)
  build(1)
  await compare()
  build(0, ['--force-render'])
  build(1, ['--force-render'])
  await compare()
})
}

assert_cli('parallel: no-render extracts IDs and checks the database', {
  args: ['-j', '2', '--no-render', '.'],
  filesystem: parallelFilesystem,
  assert_stdout_contains: [/^check_db:/m],
  assert_not_exists: [`${TMP_DIRNAME}/html/index.html`],
})

assert_cli('parallel: extraction errors prevent rendering', {
  args: ['-j', '2', '.'],
  filesystem: { ...parallelFilesystem, 'chapter0.bigb': '= Chapter 0\n\n\\unknown-macro\n' },
  assert_exit_status: 1,
  assert_stderr_contains: ['unknown macro name'],
  assert_not_exists: [`${TMP_DIRNAME}/html/index.html`],
})

assert_cli('parallel: duplicate IDs stop at the database barrier', {
  args: ['-j', '2', '.'],
  filesystem: { ...parallelFilesystem, 'chapter1.bigb': '= Chapter 1\n\n== Shared\n' },
  assert_exit_status: 1,
  assert_stderr_contains: ['duplicated ID: "shared"'],
  assert_not_exists: [`${TMP_DIRNAME}/html/index.html`, `${TMP_DIRNAME}/html/-/file/index.bigb.html`],
})

assert_cli('parallel: render errors return a failing exit status', {
  args: ['-j', '2', '.'],
  filesystem: {
    ...parallelFilesystem,
    'chapter0.bigb': '= Chapter 0\n\n\\m[[\\unknowncommand]]\n\n== Shared\n',
  },
  assert_exit_status: 1,
  assert_stdout_contains: [/^check_db:/m, 'render: chapter0.bigb'],
  assert_stderr_contains: ['Undefined control sequence'],
})

for (const phase of ['extraction', 'render']) {
it(`cli: parallel ${phase} errors are repeated after all progress output`, function() {
  this.timeout(15000)
  const root = path.join(testdir, `parallel-final-errors-${phase}`)
  fs.mkdirSync(root)
  const bad = phase === 'extraction' ? '\\unknownmacro' : '\\m[[\\unknowncommand]]'
  update_filesystem({
    'ourbigbook.json': '{}',
    'index.bigb': `= Home\n\n${bad}\n\n\\Include[other]\n`,
    'other.bigb': `= Other\n\n${bad}\n`,
  }, root)
  // One descriptor for both streams reproduces the ordering seen in a terminal.
  const logPath = path.join(root, 'build.log')
  const fd = fs.openSync(logPath, 'w')
  let out
  try {
    out = child_process.spawnSync(process.execPath, [
      path.join(__dirname, 'ourbigbook'), '--fakeroot', root, '-j', '2', '.',
    ], { cwd: root, stdio: ['ignore', fd, fd], timeout: 12000 })
  } finally {
    fs.closeSync(fd)
  }
  const log = fs.readFileSync(logPath, 'utf8')
  assert.strictEqual(out.status, 1, log)
  const marker = '\nBuild failed. Errors:\n'
  assert.strictEqual(log.split(marker).length, 2, log)
  const summary = log.slice(log.indexOf(marker) + marker.length)
  assert(summary.includes('index.bigb'), log)
  assert(summary.includes('other.bigb'), log)
  assert(!/^(render|extract_ids|copy|file|dir):/m.test(summary), log)
  const errors = summary.trim().split(/\n(?=error:)/)
  assert.strictEqual(new Set(errors).size, errors.length, summary)
})
}

for (const web of [false, true]) {
it(`cli: parallel ${web ? 'Web' : 'HTML'} worker exits fail promptly instead of hanging`, function() {
  this.timeout(10000)
  const root = path.join(testdir, `parallel-worker-exit-${web}`)
  fs.mkdirSync(root)
  update_filesystem({
    ...parallelFilesystem,
    'crash-worker.js': "if (process.argv[2] === '--internal-conversion-worker') process.exit(42)\n",
  }, root)
  const out = child_process.spawnSync(process.execPath, [
    '--require', path.join(root, 'crash-worker.js'),
    path.join(__dirname, 'ourbigbook'), '-j', '2', '.',
    ...(web ? parallelWebArgs : []),
  ], { cwd: root, encoding: 'utf8', timeout: 8000 })
  assert.strictEqual(out.status, 1, out.stdout + out.stderr)
  assert.match(out.stderr, /conversion worker exited unexpectedly \(status 42\)/)
  assert(!out.stdout.includes('check_db'))
  assert(!out.stdout.includes('render:'))
})
}

// CLI include: tests
assert_cli(
  'include: double parents are forbidden clean',
  {
    args: ['.'],
    assert_exit_status: 1,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex2]
`,
      'notindex.bigb': `= Notindex

\\Include[notindex2]
`,
      'notindex2.bigb': `= Notindex2
`,
    },
  }
)
assert_cli(
  'include: double parents are forbidden incremental',
  {
    args: ['notindex.bigb'],
    assert_exit_status: 1,
    pre_exec: [
      { cmd: ['ourbigbook', ['.']], },
      {
        filesystem_update: {
          'notindex.bigb': `= Notindex

\\Include[notindex2]
`,
        }
      },
    ],
    assert_exit_status: 1,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'notindex.bigb': `= Notindex
`,
      'notindex2.bigb': `= Notindex2
`,
    },
  }
)
// TODO https://github.com/ourbigbook/ourbigbook/issues/204
//assert_cli(
//  'include: circular dependency loop index <-> 1',
//  {
//    args: ['.'],
//    assert_exit_status: 1,
//    filesystem: {
//      'index.bigb': `= Toplevel
//
//\\Include[notindex]
//`,
//      'notindex.bigb': `= Notindex
//
//\\Include[index]
//`,
//    },
//  }
//)
assert_cli(
  'include: circular dependency loop index -> 1 <-> 2',
  {
    args: ['.'],
    assert_exit_status: 1,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'notindex.bigb': `= Notindex

\\Include[notindex2]
`,
      'notindex2.bigb': `= Notindex2

\\Include[notindex]
`,
    },
  }
)
assert_cli('include: tags show on embed include',
  {
    args: ['--embed-includes', 'index.bigb'],
    pre_exec: [
      { cmd: ['ourbigbook', ['.']], },
    ],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
\\Include[notindex2]
`,
      'notindex.bigb': `= Notindex
{tag=notindex2}
`,
      'notindex2.bigb': `= Notindex 2
`,
    },
    // TODO fails on lib with duplicate id notindex.
    //
    // This started happening when we moved Id.path from a string
    // to Id.defined_at as a reference to a File.
    //
    // Apparently this fails because of convert_dir which
    // creates the ID, and then things don't get cleaned up.
    // But works on CLI, so not worrying for now.
    //convert_dir: true,
    //convert_opts: {
    //  embed_includes: true,
    //},
    assert_xpath: {
      [`${TMP_DIRNAME}/html/index.html`]: [
        "//*[contains(@class, 'h-nav')]//x:span[@class='tags']//x:a[@href='#notindex2']",
      ],
    },
  }
)

// check_db cli

assert_cli(
  'include: all files must be included',
  {
    args: ['.'],
    assert_exit_status: 1,
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
      'notindex2.bigb': `= Notindex2
`,
    },
  }
)
assert_cli(
  'include: check_db does not run when converting a single file with --no-render',
  // Otherwise a conversion of type:
  // ``
  // ourbigbook --no-render notindex.bigb
  // ourbigbook --no-render index.bigb
  // ``
  // would fail filesAreIncluded just because of ordering, while:
  // ``
  // ourbigbook --no-render notindex.bigb
  // ourbigbook --no-render index.bigb
  // ``
  // would work. It is nicer if the pre render ordering does not matter.
  {
    args: ['--no-render', 'notindex.bigb'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex
`,
    },
  }
)
assert_cli(
  'include: check_db does not run when converting a subdirectory with --no-render',
  {
    args: ['--no-render', 'subdir'],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[subdir/notindex]
`,
      'subdir/notindex.bigb': `= Notindex
`,
    },
  }
)
assert_cli(
  'include: check_db runs when converting toplevel with --no-render',
  // When converting toplevel however, we expect the final DB to be coherent
  // as there can't be ordering issues anymore.
  {
    args: ['--no-render', '.'],
    assert_exit_status: 1,
    filesystem: {
      'index.bigb': `= Toplevel
`,
      'subdir/notindex.bigb': `= Notindex
`,
    },
  }
)
assert_cli(
  'include: --embed-includes does not mess up parent refs in db',
  // Correctly updating the refs would require work. But let's at least
  // try to not mess everything up. This was removing the notindex-h2
  // parent ref and making lint.filesAreIncluded fail. Related:
  // https://github.com/ourbigbook/ourbigbook/issues/343
  {
    args: ['--check-db-only', '.'],
    pre_exec: [
      { cmd: ['ourbigbook', ['--no-render', '.']] },
      { cmd: ['ourbigbook', ['--embed-includes', 'index.bigb']] },
    ],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

== Notindex h2
`,
    }
  }
)
assert_cli(
  'nest: x inside H that appears on incoming links of another file does not blow up',
  {
    args: ['notindex.bigb'],
    pre_exec: [
      { cmd: ['ourbigbook', ['.']] },
    ],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== asdf <qwer>

<notindex>

== qwer
`,
      'notindex.bigb': `= Notindex
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        `//x:ul[@${ourbigbook.Macro.TEST_DATA_HTML_PROP}='incoming-links']//x:a[@href='index.html#asdf-qwer']`,
      ],
    },
  }
)
assert_cli(
  'nest: x inside H linked to from another file does not blow up',
  {
    args: ['notindex.bigb'],
    pre_exec: [
      { cmd: ['ourbigbook', ['.']] },
    ],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]

== asdf <qwer zxcv>

== qwer zxcv
`,
      'notindex.bigb': `= Notindex

<asdf qwer zxcv>{id=dut}
`,
    },
    assert_xpath: {
      [`${TMP_DIRNAME}/html/notindex.html`]: [
        "//x:a[@id='dut' and @href='index.html#asdf-qwer-zxcv' and text()='asdf qwer zxcv']",
      ],
    },
  }
)
assert_cli(
  // At one point we were doing {file} conversions before check_db on CLI,
  // which could lead to infinite recursion of SQL RECURSE queries.
  'file conversion does not go infinite on duplicate ID',
  {
    args: ['.'],
    // TODO: we want 0 here. There's a bug.
    // https://github.com/ourbigbook/ourbigbook/issues/368
    assert_exit_status: 1,
    pre_exec: [
      {
        // This was going infinite previously.
        cmd: ['ourbigbook', ['.']],
        status: 1,
      },
      {
        // And then this was not automatically recovering so we fixed it too.
        filesystem_update: {
          'notindex2.bigb': `= Notindex2
`,
        }
      },
    ],
    filesystem: {
      'index.bigb': `= Toplevel

\\Include[notindex]
`,
      'notindex.bigb': `= Notindex

\\Include[notindex2]

== ourbigbook.json
{file}
`,
      'notindex2.bigb': `= Notindex2

== Notindex
`,
      'ourbigbook.json': `{}\n`,
    },
  }
)

describe('editor markup toolbar', function () {
  it('inserts cross-references and preserves selected link text', async function () {
    assert.strictEqual(apply('xref', '', 0, 0, { xrefTarget: 'love' }).value, '<love>')
    assert.strictEqual(apply('xref', 'old', 0, 3, { xrefTarget: 'love' }).value, '\\x[love][old]')
    assert.strictEqual(apply('xref', '<old>', 0, 5, { xrefTarget: '@other/love' }).value, '<@other/love>')
    const result = apply('xref', 'before love after', 7, 11, { xrefTarget: '/love' })
    assert.strictEqual(result.value, 'before \\x[/love][love] after')
    assert.strictEqual(result.selected, '')
    const extra = {}
    const html = await ourbigbook.convert('= Love\n\n' + result.value, {}, extra)
    assert.deepStrictEqual(extra.errors.map(String), [])
    assert_xpath('//x:a[text()="love"]', html)
  })

  it('detects ID completion contexts shared with VS Code', function () {
    for (const [source, query, close] of [
      ['before <Hello world', 'hello-world', '>'],
      ['{parent=Scope/Hello', 'scope/hello', '}'],
      ['{tag=@user/Hello', '@user/hello', '}'],
      ['\\x[/hello', '/hello', ']'],
      ['<', '', '>'],
    ]) {
      const completion = ourbigbook.getIdCompletionContext(source)
      assert.strictEqual(completion.query, query)
      assert.strictEqual(completion.close, close)
      assert.strictEqual(source.slice(completion.start), completion.raw)
    }
    for (const source of ['ordinary text', '<closed>', '{title=hello', '\\<escaped', '<#Topic']) {
      assert.strictEqual(ourbigbook.getIdCompletionContext(source), undefined)
    }
  })

  function apply(action, source='', start=0, end=source.length, options={}) {
    const edit = getMarkupEdit(action, source, start, end, options)
    const value = source.slice(0, edit.start) + edit.text + source.slice(edit.end)
    assert(edit.selectionStart >= 0 && edit.selectionEnd <= value.length)
    return { value, selected: value.slice(edit.selectionStart, edit.selectionEnd), edit }
  }

  it('formats and toggles selected inline text, preserving whitespace and surrounding source', function () {
    for (const [action, macro] of [['bold', 'b'], ['italic', 'i']]) {
      const result = apply(action, 'before hello after', 7, 12)
      assert.strictEqual(result.value, `before \\${macro}[hello] after`)
      assert.strictEqual(result.selected, 'hello')
      assert.strictEqual(apply(action, result.value, result.edit.selectionStart, result.edit.selectionEnd).value, 'before hello after')
      assert.strictEqual(apply(action, `\\${macro}[hello]`).value, 'hello')
      assert.strictEqual(apply(action, ' hello ').value, ` \\${macro}[hello] `)
      assert.strictEqual(apply(action, 'one\n\ntwo').value, `\\${macro}[one]\n\n\\${macro}[two]`)
      assert.strictEqual(apply(action, '* one\n  * two').value, `* \\${macro}[one]\n  * \\${macro}[two]`)
      assert.strictEqual(apply(action, `\\${macro}[one] and \\${macro}[two]`).value, `\\${macro}[\\${macro}[one] and \\${macro}[two]]`)
    }
  })

  it('inserts replaceable placeholders and links with a useful selection', function () {
    for (const [action, selected] of [
      ['bold', 'bold text'], ['italic', 'italic text'], ['code', 'code'],
      ['code-block', 'Code goes here'], ['bullet-list', 'List item'],
      ['numbered-list', 'List item'], ['quote', 'Quoted text'],
      ['table', 'Heading 1'], ['heading-2', 'Heading'],
      ['math', 'x^2'], ['math-block', '\\frac{a}{b}'],
    ]) assert.strictEqual(apply(action).selected, selected, action)
    const result = apply('bold', 'before after', 7, 7)
    assert.strictEqual(result.value, 'before \\b[bold text]after')
    assert.strictEqual(apply('link').value, 'http://example.com[link text]')
    assert.strictEqual(apply('link').selected, 'http://example.com')
    assert.strictEqual(apply('link', 'OurBigBook').value, 'http://example.com[OurBigBook]')
    assert.strictEqual(apply('link', 'OurBigBook').selected, 'http://example.com')
    assert.strictEqual(apply('link', 'https://example.org').value, 'https://example.org[link text]')
    assert.strictEqual(apply('link', 'https://example.org').selected, 'link text')
  })

  it('inserts block images from URLs or titles without consuming surrounding text', function () {
    const placeholder = '\\Image[http://example.com/image.jpg]\n{title=Image title}'
    assert.strictEqual(apply('image').value, placeholder)
    assert.strictEqual(apply('image').selected, 'http://example.com/image.jpg')
    assert.strictEqual(apply('image', 'A sunset').value, '\\Image[http://example.com/image.jpg]\n{title=A sunset}')
    const url = 'https://example.org/sunset.jpg'
    const result = apply('image', `before ${url} after`, 7, 7 + url.length)
    assert.strictEqual(result.value, `before \n\n\\Image[${url}]\n{title=Image title}\n\n after`)
    assert.strictEqual(result.selected, 'Image title')
    assert.strictEqual(apply('image', 'before after', 7, 7).value, `before \n\n${placeholder}\n\nafter`)
    assert.strictEqual(apply('image', '\r\n', 0, 0).value, placeholder.replace('\n', '\r\n') + '\r\n\r\n')
  })

  it('inserts uploaded image paths as a single block without a title or username', function () {
    assert.strictEqual(apply('image', '', 0, 0, { imageSource: 'photo.png' }).value, '\\Image[photo.png]')
    const options = { imageSource: '/images/my picture[1].png' }
    const markup = '\\Image[/images/my picture\\[1\\].png]'
    const result = apply('image', 'before after', 7, 7, options)
    assert.strictEqual(result.value, `before \n\n${markup}\n\nafter`)
    assert.strictEqual(result.selected, '')
    assert.strictEqual(apply('image', 'replace me', 0, 10, options).value, markup)
  })

  it('formats whole touched lines without consuming the following line', function () {
    assert.strictEqual(apply('bullet-list', 'one\ntwo\nthree', 1, 4).value, '* one\n\ntwo\nthree')
    assert.strictEqual(apply('bullet-list', 'one\ntwo', 1, 1).value, '* one\n\ntwo')
    assert.strictEqual(apply('bullet-list', 'one\ntwo').value, '* one\n* two')
    assert.strictEqual(apply('bullet-list', '* one\n  * two').value, 'one\n  two')
    assert.strictEqual(apply('numbered-list', 'one\ntwo').value, '\\Ol[\n* one\n* two\n]')
    assert.strictEqual(apply('quote', 'before\none\n\ntwo\nafter', 7, 15).value, 'before\n\n> one\n\n  two\n\nafter')
    assert.strictEqual(apply('quote', '\nnext', 0, 0).value, '> Quoted text\n\nnext')
    assert.strictEqual(apply('heading-2', '== Old heading').value, '== Old heading')
    assert.strictEqual(apply('heading-3', '== Old heading').value, '=== Old heading')
  })

  it('indents by two spaces, preserves the cursor, and handles Windows line endings', function () {
    const result = apply('indent', 'one\ntwo', 1, 1)
    assert.strictEqual(result.value, '  one\ntwo')
    assert.strictEqual(result.edit.selectionStart, 3)
    assert.strictEqual(result.selected, '')
    assert.strictEqual(apply('outdent', result.value, 3, 3).edit.selectionStart, 1)
    assert.strictEqual(apply('outdent', ' one\n  two\n\tthree').value, 'one\ntwo\nthree')
    assert.strictEqual(apply('indent', 'one\ntwo\nthree', 0, 4).value, '  one\ntwo\nthree')
    assert.strictEqual(apply('bullet-list', 'one\r\ntwo\r\nthree', 0, 5).value, '* one\r\n\r\ntwo\r\nthree')
    assert.strictEqual(apply('quote', 'one\r\ntwo').value, '> one\r\n  two')
  })

  it('makes tables from tab-separated rows, padding uneven rows', function () {
    const result = apply('table', 'Name\tCount\nApples\t2\nPears')
    assert.strictEqual(result.value, '|| Name\n|| Count\n\n| Apples\n| 2\n\n| Pears\n| ')
    assert.strictEqual(result.selected, 'Name')
    assert.strictEqual(apply('table', 'First\nSecond').value, '|| First\n\n| Second')
    assert.strictEqual(apply('table', 'before after', 7, 7).value, 'before \n\n' + apply('table').value + '\n\nafter')
    assert.strictEqual(apply('table', 'Name\tCount\nApples\t').value, '|| Name\n|| Count\n\n| Apples\n| ')
  })

  it('generates valid markup and preserves code literals through the real converter', async function () {
    const cases = [
      ['bold', 'one\n\ntwo', /<b>one<\/b>/],
      ['italic', '* one\n  * two', /<i>two<\/i>/],
      ['link', 'a label', /<a href="http:\/\/example.com"[^>]*>a label<\/a>/],
      ['link', 'https://example.org/path?q[]=value', /<a href="https:\/\/example.org\/path\?q%5B%5D=value"[^>]*>link text<\/a>/],
      ['image', 'A sunset', /<img[^>]*src="http:\/\/example.com\/image.jpg"/],
      ['image', 'https://example.org/image.jpg?q[]=value', /<img[^>]*src="https:\/\/example.org\/image.jpg\?q%5B%5D=value"/],
      ['bullet-list', 'one\ntwo', /<ul/],
      ['numbered-list', 'one\ntwo', /<ol/],
      ['quote', 'first\n\nsecond', /<blockquote[^>]*>\s*<div class="p"[^>]*>first<\/div>\s*<div class="p"[^>]*>second<\/div>\s*<\/blockquote>/],
      ['table', 'Name\tCount\nApples\t2\nPears', /<th[^>]*>Name<\/th>/],
      ['heading-2', 'Section', /<h2/],
      ['code', 'a`b[]\\c', /<code>a`b\[\]\\c<\/code>/],
      ['code-block', 'const s = `x`\n// `` and ```', /<pre/],
      ['math', '\\sqrt{x^2 + y^2}', /class="katex"/],
      ['math', '\\text{\\$5}', /class="katex"/],
      ['math-block', '\\frac{a}{b}', /class="equation"/],
      ['math', '\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}', /class="equation"/],
    ]
    for (const [action, source, expected] of cases) {
      const extra = {}
      const result = apply(action, source)
      const html = await ourbigbook.convert('= Title\n\n' + result.value, { body_only: true }, extra)
      assert.deepStrictEqual(extra.errors.map(String), [], action)
      assert.match(html, expected, action)
    }
    for (const action of ['bold', 'italic', 'link', 'image', 'code', 'code-block', 'math', 'math-block', 'bullet-list', 'numbered-list', 'quote', 'table', 'heading-2']) {
      const extra = {}
      await ourbigbook.convert('= Title\n\n' + apply(action).value, { body_only: true }, extra)
      assert.deepStrictEqual(extra.errors.map(String), [], action)
    }
    const headings = ['heading-2', 'heading-3', 'heading-4'].map((action, i) => apply(action, `Section ${i}`).value)
    const extra = {}
    const html = await ourbigbook.convert('= Title\n\n' + headings.join('\n\n'), { body_only: true }, extra)
    assert.deepStrictEqual(extra.errors.map(String), [])
    for (const level of [2, 3, 4]) assert(html.includes(`<h${level}`))
  })

  it('applies one Monaco edit with undo boundaries, restores the selection, and focuses the editor', function () {
    let value = 'before\nhello after'
    const calls = []
    class Range {
      constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
        Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn })
      }
      getStartPosition() { return { lineNumber: this.startLineNumber, column: this.startColumn } }
      getEndPosition() { return { lineNumber: this.endLineNumber, column: this.endColumn } }
    }
    let selection = new Range(2, 1, 2, 6)
    const model = {
      getValue: () => value,
      getOffsetAt: ({ lineNumber, column }) => value.split('\n').slice(0, lineNumber - 1).reduce((offset, line) => offset + line.length + 1, 0) + column - 1,
      getPositionAt: offset => {
        const lines = value.slice(0, offset).split('\n')
        return { lineNumber: lines.length, column: lines[lines.length - 1].length + 1 }
      },
    }
    const editor = {
      getModel: () => model,
      getSelection: () => selection,
      pushUndoStop: () => calls.push('undo stop'),
      executeEdits: (source, edits, cursorState) => {
        calls.push(source)
        assert.strictEqual(edits.length, 1)
        const { range, text } = edits[0]
        const start = model.getOffsetAt(range.getStartPosition())
        const end = model.getOffsetAt(range.getEndPosition())
        value = value.slice(0, start) + text + value.slice(end)
        ;[selection] = cursorState()
      },
      focus: () => calls.push('focus'),
      revealRangeInCenterIfOutsideViewport: range => assert.strictEqual(range, selection),
    }
    applyEditorMarkup({ editor, monaco: { Range, Selection: Range } }, 'bold')
    assert.strictEqual(value, 'before\n\\b[hello] after')
    assert.deepStrictEqual(selection, new Range(2, 4, 2, 9))
    assert.deepStrictEqual(calls, ['undo stop', 'ourbigbook-toolbar', 'undo stop', 'focus'])
  })

  it('preserves selected LaTeX, inserts math placeholders, and handles dollar delimiters', function () {
    const result = apply('math', 'before \\frac{x}{2} after', 7, 18)
    assert.strictEqual(result.value, 'before $\\frac{x}{2}$ after')
    assert.strictEqual(result.selected, '\\frac{x}{2}')
    assert.strictEqual(apply('math').value, '$x^2$')
    assert.strictEqual(apply('math-block').value, '$$\n\\frac{a}{b}\n$$')
    assert.strictEqual(apply('math', '\\text{\\$5}').value, '\\m[[\n\\text{\\$5}\n]]')
    assert.strictEqual(apply('math-block', 'a\r\nb').value, '$$\r\na\r\nb\r\n$$')
    assert.strictEqual(apply('math-block', 'a $$ b').value, '$$$\na $$ b\n$$$')
  })

  it('initializes the standalone demo without an input modifier and shares toolbar configuration with web', async function () {
    // Use a small DOM/Monaco adapter, but run the real editor constructor and converter.
    const { DOMImplementation } = require('xmldom')
    const doc = new DOMImplementation().createDocument(null, null, null)
    const createElement = doc.createElement.bind(doc)
    doc.createElement = name => {
      const elem = createElement(name)
      elem.listeners = {}
      elem.addEventListener = (name, listener) => { elem.listeners[name] = listener }
      elem.append = (...children) => children.forEach(child => elem.appendChild(child))
      elem.remove = () => elem.parentNode?.removeChild(elem)
      elem.showModal = () => { elem.open = true }
      elem.close = () => { elem.open = false; elem.listeners.close?.() }
      elem.requestSubmit = () => elem.listeners.submit?.({ preventDefault: () => {} })
      elem.focus = () => { doc.activeElement = elem }
      elem.classList = {
        add: name => elem.setAttribute('class', name),
        remove: () => elem.removeAttribute('class'),
      }
      elem.querySelectorAll = selector => Array.from(elem.getElementsByTagName('*')).filter(child =>
        ['button', 'select'].includes(child.tagName) && (!selector.includes(':enabled') || !child.disabled))
      return elem
    }
    const oldDocument = global.document
    const oldWindow = global.window
    global.document = doc
    const windowListeners = new Set()
    global.window = {
      addEventListener: (name, listener) => windowListeners.add(listener),
      removeEventListener: (name, listener) => windowListeners.delete(listener),
    }
    const findExample = node => {
      if (node.attrs?.some(attr => attr.name === 'id' && attr.value === 'example')) return node
      for (const child of node.childNodes || []) {
        const found = findExample(child)
        if (found) return found
      }
    }
    const example = findExample(require('parse5').parse(fs.readFileSync(path.join(__dirname, 'editor.html'), 'utf8')))
    const source = example.childNodes.map(node => node.value || '').join('')
    const editors = []
    try {
      for (const options of [undefined, { toolbarHeaderLevels: [] }, {
        toolbarHeaderLevels: [2, 3, 4], titleSource: 'Web title', modifyEditorInput: ourbigbook.modifyEditorInput,
        onImage: editor => { editor.imageRequested = true },
      }]) {
        let value = options?.titleSource ? 'Web body.' : source
        const root = doc.createElement('div')
        let completionProvider
        let completionDisposed = false
        let modelDisposed = false
        let onScroll
        let onCursor
        let selection
        const model = {
          getValue: () => value,
          getValueInRange: range => value.slice(range.startColumn - 1, range.endColumn - 1),
          getOffsetAt: position => position.column - 1,
          getPositionAt: offset => ({ lineNumber: 1, column: offset + 1 }),
          getLineContent: () => value,
          getVersionId: () => value,
          isDisposed: () => modelDisposed,
          dispose: () => { modelDisposed = true },
        }
        const monacoEditor = {
          getSelection: () => selection,
          setSelection: next => { selection = next },
          focus: () => {},
          pushUndoStop: () => {},
          revealRangeInCenterIfOutsideViewport: () => {},
          executeEdits: (source, edits, cursorState) => {
            for (const edit of edits) value = value.slice(0, edit.range.startColumn - 1) + edit.text + value.slice(edit.range.endColumn - 1)
            ;[selection] = cursorState()
          },
          getModel: () => model,
          getValue: () => value,
          addCommand: () => {},
          onDidChangeModelContent: () => {},
          onDidScrollChange: callback => { onScroll = callback },
          onDidChangeCursorPosition: callback => { onCursor = callback },
          deltaDecorations: () => [],
          dispose: () => {
            // Monaco may emit view events during teardown.
            onScroll({})
            onCursor({ position: { lineNumber: 1 } })
            model.dispose()
          },
        }
        const monaco = {
          languages: {
            register: () => {}, setMonarchTokensProvider: () => {},
            CompletionItemKind: { Reference: 1 },
            registerCompletionItemProvider: (language, provider) => {
              completionProvider = provider
              return { dispose: () => { completionDisposed = true } }
            },
          },
          Range: class {
            constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
              Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn })
            }
            getStartPosition() { return { lineNumber: this.startLineNumber, column: this.startColumn } }
            getEndPosition() { return { lineNumber: this.endLineNumber, column: this.endColumn } }
          },
          editor: { defineTheme: () => {}, create: () => monacoEditor },
          KeyMod: { CtrlCmd: 1 }, KeyCode: { Enter: 1 },
        }
        monaco.Selection = monaco.Range
        const editor = new OurbigbookEditor(root, value, monaco, ourbigbook, () => {}, options)
        editors.push(editor)
        const initialResult = await new Promise(resolve => { editor.options.postBuildCallback = resolve })
        assert.deepStrictEqual(initialResult.errors.map(String), [])
        assert.strictEqual(typeof editor.lastInput, 'string')
        if (options?.titleSource) {
          assert.strictEqual(editor.lastInput, '= Web title\n\nWeb body.\n')
        } else {
          assert.strictEqual(editor.lastInput, source)
          assert.match(editor.output_elem.innerHTML, /Ourbigbook hello world/)
          assert.match(editor.output_elem.innerHTML, /class="katex"/)
        }
        const controls = editor.toolbar_elem.querySelectorAll('button, select')
        assert(controls.some(control => control.getAttribute('data-action') === 'math'))
        assert(controls.some(control => control.getAttribute('data-action') === 'math-block'))
        assert(controls.some(control => control.getAttribute('data-action') === 'image'))
        assert(!controls.some(control => control.getAttribute('data-action') === 'upload-image'))
        const imageButtons = controls.filter(control => control.getAttribute('data-action') === 'image')
        assert.strictEqual(imageButtons.length, 1)
        if (options?.onImage) {
          imageButtons[0].listeners.click()
          assert.strictEqual(editor.imageRequested, true)
        }
        const select = controls.find(control => control.tagName === 'select')
        assert.deepStrictEqual(select ? Array.from(select.getElementsByTagName('option')).slice(1).map(option => option.value) : [],
          (options?.toolbarHeaderLevels || [1, 2, 3, 4, 5, 6]).map(level => `heading-${level}`))
        editor.setToolbarDisabled(true)
        assert(controls.every(control => control.disabled))
        editor.setToolbarDisabled(false)
        assert(controls.every(control => !control.disabled))
        assert.strictEqual(root.firstChild, editor.toolbar_elem)
        assert.strictEqual(editor.output_elem.parentNode.className, 'editor-panes')
        const draftId = Object.keys(editor.completionIds)[0]
        assert(draftId)
        value = `<${draftId}>`
        const position = { lineNumber: 1, column: 2 }
        const token = { isCancellationRequested: false }
        const complete = () => completionProvider.provideCompletionItems(model, position, {}, token)
        const result = await complete()
        const suggestion = result.suggestions.find(item => item.insertText === `${draftId}>`)
        assert(suggestion)
        assert.strictEqual(suggestion.label, `${draftId} | ${options?.titleSource || 'Ourbigbook hello world'}`)
        assert.strictEqual(suggestion.insertText, `${draftId}>`)
        assert.strictEqual(suggestion.range.startColumn, 2)
        assert.strictEqual(suggestion.range.endColumn, value.length + 1)
        assert.strictEqual(await completionProvider.provideCompletionItems({}, position, {}, token), undefined)
        editor.options.getIdCompletions = async () => [
          { id: draftId, title: 'Old title' }, { id: '@other/saved', title: 'Saved title' },
        ]
        const remoteResult = await complete()
        assert.strictEqual(remoteResult.suggestions.filter(item => item.label === suggestion.label).length, 1)
        assert.strictEqual(remoteResult.suggestions.find(item => item.label === '@other/saved | Saved title').insertText, '@other/saved>')
        editor.options.idCompletionPrefix = '@current'
        editor.options.convertOptions.ref_prefix = '@current'
        editor.completionIds['@other/draft'] = {}
        editor.completionIds['@current/draft'] = {}
        editor.options.getIdCompletions = async () => ['@current/saved', '@other/saved', '@current-other/saved'].map(id => ({ id, title: 'Saved title' }))
        const ownResult = await complete()
        assert.deepStrictEqual(ownResult.suggestions.map(item => item.label), ['draft', 'saved | Saved title'])
        assert.deepStrictEqual(ownResult.suggestions.map(item => item.insertText), ['draft>', 'saved>'])
        const fetchCompletions = editor.options.getIdCompletions
        delete editor.options.getIdCompletions
        editor.completionIds['@current/love'] = {}
        editor.completionTitles['@current/love'] = 'Love'
        for (const [source, column, expected] of [
          ['<lo', 4, '<love>'],
          ['before <lo> after', 11, 'before <love> after'],
          ['<love>', 4, '<love>'],
          ['{tag=lo', 8, '{tag=love}'],
          ['\\x[lo', 6, '\\x[love]'],
          ['</lo', 5, '</love>'],
        ]) {
          value = source
          position.column = column
          const item = (await complete()).suggestions.find(item => item.label === 'love | Love')
          assert(item)
          assert.strictEqual(value.slice(0, item.range.startColumn - 1) + item.insertText + value.slice(item.range.endColumn - 1), expected)
        }
        const oldTree = editor.lastHeaderTree
        const scoped = {}
        await ourbigbook.convert('= Scoped\n{scope}\n\nBody', { render: false }, scoped)
        editor.lastHeaderTree = scoped.context.header_tree
        value = '<lo'
        position.column = 4
        assert.strictEqual((await complete()).suggestions.find(item => item.label === 'love | Love').insertText, '/love>')
        editor.lastHeaderTree = oldTree
        editor.options.getIdCompletions = fetchCompletions
        value = '<@other/>'
        position.column = value.length
        const otherResult = await complete()
        assert.deepStrictEqual(otherResult.suggestions.map(item => item.label), ['@other/draft', '@other/saved | Saved title'])
        assert.deepStrictEqual(otherResult.suggestions.map(item => item.insertText), ['@other/draft>', '@other/saved>'])
        position.column = 2
        delete editor.options.idCompletionPrefix
        delete editor.options.convertOptions.ref_prefix
        // Monaco keeps the initial request alive while <lo is typed quickly.
        // It needs incomplete results from that request to ask for the new prefix.
        value = '<'
        const requests = []
        let finishRequest
        editor.options.getIdCompletions = query => {
          requests.push(query)
          return new Promise(resolve => { finishRequest = resolve })
        }
        const fastResult = complete()
        value = '<l'
        await new Promise(resolve => setTimeout(resolve, 160))
        assert.deepStrictEqual(requests, [''])
        value = '<lo'
        finishRequest([{ id: '@current/long-id', title: 'Long title' }])
        const firstResult = await fastResult
        assert(firstResult.incomplete)
        assert(firstResult.suggestions.some(item => item.insertText === '@current/long-id>'))
        position.column = 4
        const updatedResult = complete()
        await new Promise(resolve => setTimeout(resolve, 160))
        assert.deepStrictEqual(requests, ['', 'lo'])
        finishRequest([{ id: '@current/long-id', title: 'Long title' }])
        const updatedSuggestion = (await updatedResult).suggestions.find(item => item.insertText === '@current/long-id>')
        assert.strictEqual(updatedSuggestion.range.startColumn, 2)
        assert.strictEqual(updatedSuggestion.range.endColumn, 4)
        value = '<'
        position.column = 2
        const cancelledResult = complete()
        token.isCancellationRequested = true
        assert.strictEqual(await cancelledResult, undefined)
        delete editor.options.getIdCompletions
        if (options?.titleSource) {
          value = 'Love'
          selection = new monaco.Range(1, 1, 1, 5)
          editor.options.idCompletionPrefix = '@current'
          editor.options.convertOptions.ref_prefix = '@current'
          editor.options.getIdCompletions = async () => [{ id: '@current/love', title: 'Love' }, { id: '@other/love', title: 'Other love' }]
          controls.find(control => control.getAttribute('data-action') === 'xref').listeners.click()
          const dialog = root.getElementsByTagName('dialog')[0]
          assert(dialog.open)
          const input = dialog.getElementsByTagName('input')[0]
          assert.strictEqual(input.value, 'Love')
          input.value = 'missing'
          input.listeners.input()
          input.value = 'Love'
          input.listeners.input()
          await new Promise(resolve => setTimeout(resolve, 170))
          const matches = dialog.getElementsByTagName('option')
          assert.strictEqual(matches.length, 1)
          assert.strictEqual(matches[0].textContent, 'love | Love')
          input.listeners.keydown({ key: 'ArrowDown', preventDefault: () => {} })
          const resultList = dialog.getElementsByTagName('select')[0]
          assert.strictEqual(doc.activeElement, resultList)
          resultList.listeners.keydown({ key: 'Enter', preventDefault: () => {} })
          assert.strictEqual(value, '\\x[love][Love]')
          assert.strictEqual(root.getElementsByTagName('dialog').length, 0)
          const unchanged = value
          editor.openXrefDialog()
          root.getElementsByTagName('dialog')[0].listeners.cancel({ preventDefault: () => {} })
          assert.strictEqual(value, unchanged)
          assert.strictEqual(root.getElementsByTagName('dialog').length, 0)
          delete editor.options.idCompletionPrefix
          delete editor.options.convertOptions.ref_prefix
          delete editor.options.getIdCompletions
        }
        // Empty documents must also render without passing undefined to convert.
        value = ''
        await editor.convertInput()
        assert.strictEqual(typeof editor.lastInput, 'string')
        // A conversion already in flight must not update a detached editor.
        let finishConversion
        editor.ourbigbook = { ...ourbigbook, convert: () => new Promise(resolve => { finishConversion = resolve }) }
        editor.options.postBuildCallback = () => assert.fail('Preview callback after disposal')
        editor.options.scrollPreviewToSourceLineCallback = () => assert.fail('Scroll callback after disposal')
        const previousPreview = editor.output_elem.innerHTML
        const pendingConversion = editor.convertInput()
        editor.dispose()
        assert(completionDisposed)
        assert(modelDisposed)
        finishConversion('Late preview')
        await pendingConversion
        assert.strictEqual(editor.output_elem.innerHTML, previousPreview)
        onScroll({})
        onCursor({ position: { lineNumber: 1 } })
      }
    } finally {
      for (const editor of editors) editor.dispose()
      if (oldDocument === undefined) delete global.document
      else global.document = oldDocument
      if (oldWindow === undefined) delete global.window
      else global.window = oldWindow
    }
    assert.strictEqual(windowListeners.size, 0)
  })
})
