const NARROW_FRAME = 480
const PATH_TYPES = new Set([
  'VECTOR',
  'BOOLEAN_OPERATION',
  'STAR',
  'POLYGON',
  'LINE',
])
const SHAPE_TYPES = new Set([
  ...PATH_TYPES,
  'ELLIPSE',
  'RECTANGLE',
  'GROUP',
  'FRAME',
  'INSTANCE',
  'COMPONENT',
])
const TRANSLIT = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'sch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
  ә: 'a',
  ғ: 'g',
  қ: 'q',
  ң: 'n',
  ө: 'o',
  ұ: 'u',
  ү: 'u',
  һ: 'h',
  і: 'i',
}

figma.showUI(__html__, { width: 360, height: 400, themeColors: true })

const post = (message) => figma.ui.postMessage(message)

const messageOf = (error) => String(error?.message ?? error)

const slug = (text) =>
  text
    .toLowerCase()
    .split('')
    .map((char) => TRANSLIT[char] ?? char)
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'node'

const fileId = (node) => node.id.replace(/[:;]/g, '-')

const label = (node) => `${fileId(node)}-${slug(node.name)}`

const paintsOf = (node) => [
  ...(Array.isArray(node.fills) ? node.fills : []),
  ...(Array.isArray(node.strokes) ? node.strokes : []),
]

const track = (map, key, id) => {
  if (!map.has(key)) map.set(key, [])
  map.get(key).push(id)
}

const collectRefs = (restNode, refs) => {
  for (const paint of [
    ...(restNode.fills ?? []),
    ...(restNode.strokes ?? []),
  ]) {
    if (paint.imageRef) track(refs, paint.imageRef, restNode.id)
  }
  for (const child of restNode.children ?? []) collectRefs(child, refs)
}

const svgKey = (svg) => svg.replace(/(id="|url\(#|href="#)[^")]*/g, '$1')

const sniff = (bytes) => {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'gif'
  if (bytes[8] === 0x57 && bytes[9] === 0x45) return 'webp'
  return 'bin'
}

const collectVariables = (value, ids) => {
  if (!value || typeof value !== 'object') return
  if (value.type === 'VARIABLE_ALIAS' && value.id) {
    ids.add(value.id)
    return
  }
  for (const key of Object.keys(value)) collectVariables(value[key], ids)
}

const sectionsOf = (root) => {
  if (!('children' in root)) return []
  const sections = []
  for (const child of root.children) {
    if (!child.visible) continue
    const isContainer =
      'children' in child &&
      child.children.length > 1 &&
      child.height >= root.height * 0.5
    if (isContainer)
      sections.push(...child.children.filter((inner) => inner.visible))
    else sections.push(child)
  }
  return sections
}

const describeSelection = () =>
  post({
    type: 'selection',
    items: figma.currentPage.selection.map((node) => ({
      name: node.name,
      width: Math.round(node.width),
      height: Math.round(node.height),
    })),
  })

const run = async (options) => {
  const roots = [...figma.currentPage.selection]
  if (roots.length === 0) {
    post({ type: 'error', text: 'Ничего не выделено' })
    return
  }

  const index = {
    tool: 'megacam-figma-dump',
    version: 1,
    exportedAt: new Date().toISOString(),
    file: figma.root.name,
    page: { id: figma.currentPage.id, name: figma.currentPage.name },
    roots: [],
    shots: {},
    svg: {},
    images: {},
    videos: {},
    variables: {},
    errors: [],
  }
  const usage = new Map()
  const restRefs = new Map()
  const videoUsage = new Map()
  const videoNodes = []
  const variableIds = new Set()
  const vectors = []
  let sent = 0

  const emit = (path, data) => {
    post({ type: 'file', path, data })
    sent += 1
  }

  const fail = (node, step, error) =>
    index.errors.push({
      node: node.id,
      name: node.name,
      step,
      message: messageOf(error),
    })

  for (const root of roots) {
    const entry = {
      id: root.id,
      name: root.name,
      type: root.type,
      width: root.width,
      height: root.height,
    }
    index.roots.push(entry)

    post({ type: 'progress', text: `${root.name}: дерево узлов` })
    try {
      const rest = await root.exportAsync({ format: 'JSON_REST_V1' })
      entry.json = `nodes/${label(root)}.json`
      emit(entry.json, JSON.stringify(rest))
      if (rest?.document) collectRefs(rest.document, restRefs)
    } catch (error) {
      fail(root, 'json', error)
    }

    const css = {}
    let count = 0

    const visit = async (node, hidden = false) => {
      count += 1
      const childHidden = hidden || !node.visible
      if (count % 200 === 0)
        post({ type: 'progress', text: `${root.name}: обход, ${count} узлов` })

      const paints = paintsOf(node)
      for (const paint of paints) {
        if (paint.type === 'IMAGE' && paint.imageHash)
          track(usage, paint.imageHash, node.id)
        if (paint.type === 'VIDEO' && paint.videoHash) {
          track(videoUsage, paint.videoHash, node.id)
          if (!videoNodes.includes(node)) videoNodes.push(node)
        }
      }
      collectVariables([node.boundVariables, paints, node.effects], variableIds)

      if (options.css && typeof node.getCSSAsync === 'function') {
        try {
          css[node.id] = await node.getCSSAsync()
        } catch (error) {
          fail(node, 'css', error)
        }
      }

      let vectorOnly =
        SHAPE_TYPES.has(node.type) &&
        !paints.some(
          (paint) => paint.type === 'IMAGE' || paint.type === 'VIDEO',
        )
      let hasPath = PATH_TYPES.has(node.type)
      const states = []
      for (const child of 'children' in node ? node.children : []) {
        const state = await visit(child, childHidden)
        states.push({ child, ...state })
        vectorOnly &&= state.vectorOnly
        hasPath ||= state.hasPath
      }
      if (!(vectorOnly && hasPath) && !childHidden) {
        for (const state of states) {
          if (state.vectorOnly && state.hasPath && state.child.visible)
            vectors.push(state.child)
        }
      }
      return { vectorOnly, hasPath }
    }

    const rootState = await visit(root)
    if (rootState.vectorOnly && rootState.hasPath) vectors.push(root)

    if (options.css) {
      entry.css = `css/${label(root)}.json`
      emit(entry.css, JSON.stringify(css))
    }

    if (options.shots) {
      const scale = root.width <= NARROW_FRAME ? 2 : 1
      for (const node of [root, ...sectionsOf(root)]) {
        post({ type: 'progress', text: `Снимок: ${node.name}` })
        try {
          const png = await node.exportAsync({
            format: 'PNG',
            constraint: { type: 'SCALE', value: scale },
          })
          const path = `shots/${label(root)}/${label(node)}.png`
          emit(path, png)
          index.shots[node.id] = { file: path, name: node.name, scale }
        } catch (error) {
          fail(node, 'shot', error)
        }
      }
    }
  }

  if (options.svg) {
    const seen = new Map()
    for (const [position, node] of vectors.entries()) {
      post({
        type: 'progress',
        text: `SVG ${position + 1} из ${vectors.length}`,
      })
      try {
        const svg = await node.exportAsync({ format: 'SVG_STRING' })
        let path = seen.get(svgKey(svg))
        if (!path) {
          path = `svg/${label(node)}.svg`
          seen.set(svgKey(svg), path)
          emit(path, svg)
        }
        index.svg[node.id] = { file: path, name: node.name }
      } catch (error) {
        fail(node, 'svg', error)
      }
    }
  }

  const restOnly = new Set()
  for (const [ref, nodes] of restRefs) {
    if (usage.has(ref)) continue
    usage.set(ref, nodes)
    restOnly.add(ref)
  }

  let position = 0
  for (const [hash, nodes] of usage) {
    position += 1
    const origin = restOnly.has(hash) ? { onlyInRest: true } : {}
    if (!options.images) {
      index.images[hash] = { nodes, ...origin }
      continue
    }
    post({ type: 'progress', text: `Картинка ${position} из ${usage.size}` })
    try {
      const image = figma.getImageByHash(hash)
      if (!image) throw new Error('картинки с таким хешем нет')
      const bytes = await image.getBytesAsync()
      const size = await image.getSizeAsync()
      const file = `images/${hash}.${sniff(bytes)}`
      emit(file, bytes)
      index.images[hash] = {
        file,
        width: size.width,
        height: size.height,
        bytes: bytes.length,
        nodes,
        ...origin,
      }
    } catch (error) {
      index.images[hash] = { nodes, ...origin, unavailable: messageOf(error) }
      if (!origin.onlyInRest)
        index.errors.push({
          image: hash,
          step: 'image',
          message: messageOf(error),
        })
    }
  }

  for (const [hash, nodes] of videoUsage)
    index.videos[hash] = { nodes, frames: {} }
  for (const node of videoNodes) {
    post({ type: 'progress', text: `Кадр видео: ${node.name}` })
    try {
      const png = await node.exportAsync({
        format: 'PNG',
        constraint: { type: 'SCALE', value: 2 },
      })
      const path = `videos/${label(node)}.png`
      emit(path, png)
      for (const paint of paintsOf(node)) {
        if (paint.type === 'VIDEO' && paint.videoHash)
          index.videos[paint.videoHash].frames[node.id] = path
      }
    } catch (error) {
      fail(node, 'video', error)
    }
  }

  for (const id of variableIds) {
    try {
      const variable = await figma.variables.getVariableByIdAsync(id)
      if (!variable) {
        index.variables[id] = null
        continue
      }
      const collection = await figma.variables.getVariableCollectionByIdAsync(
        variable.variableCollectionId,
      )
      index.variables[id] = {
        name: variable.name,
        type: variable.resolvedType,
        collection: collection?.name ?? null,
        remote: variable.remote,
        valuesByMode: variable.valuesByMode,
      }
    } catch (error) {
      index.variables[id] = { error: messageOf(error) }
    }
  }

  emit('index.json', JSON.stringify(index, null, 2))
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  post({
    type: 'done',
    name: `figma-${slug(figma.root.name)}-${stamp}`,
    files: sent,
    errors: index.errors.length,
  })
}

figma.on('selectionchange', describeSelection)

figma.ui.onmessage = async (message) => {
  if (message.type === 'ready') {
    describeSelection()
    return
  }
  if (message.type !== 'run') return
  try {
    await run(message.options)
  } catch (error) {
    post({ type: 'error', text: messageOf(error) })
  }
}
