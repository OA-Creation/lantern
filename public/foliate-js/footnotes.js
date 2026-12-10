const getTypes = el => new Set(el?.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type')?.split(/\s+/).filter(Boolean))
const getRoles = el => new Set(el?.getAttribute?.('role')?.split(/\s+/).filter(Boolean))

const isSuper = el => {
    if (!el) return false
    if (el.matches?.('sup')) return true
    const getStyle = el.ownerDocument?.defaultView?.getComputedStyle
        ?? (typeof getComputedStyle === 'function' ? getComputedStyle : null)
    const verticalAlign = getStyle?.(el)?.verticalAlign ?? el.style?.verticalAlign ?? ''
    return verticalAlign === 'super'
        || verticalAlign === 'top'
        || verticalAlign === 'text-top'
        || /^\d/.test(verticalAlign)
}

const FOOTNOTE_MARKER_PATTERN = /^(?:[\[\uFF3B\u3014\u3010(\uFF08]\s*(?:(?:[注註]\s*)?\d{1,4}[a-z]?|[ivxlcdm]{1,4}|\*{1,3}|[†‡※])\s*[\]\uFF3D\u3015\u3011)\uFF09]|[\u2460-\u2473\u3251-\u325F\u32B1-\u32BF]|(?:\*{1,3}|\uFF0A{1,3}|[†‡※])|(?:[注註]释?\s*\d{1,4}))$/i
const BARE_NOTE_NUMBER_PATTERN = /^\d{1,4}$/
const EXTERNAL_PROTOCOL_PATTERN = /^(?:https?|mailto|tel|javascript|data|ftp):/i
const FOOTNOTE_FRAGMENT_KEYWORD_PATTERN = /(?:^|[^a-z])(?:fn|ftn|edn|note|notes|endnote|endnotes|footnote|footnotes|rearnote|annot|annotation|ref|refs|zhu|zhushi|comment|calibre_link|filepos)(?:[^a-z]|$|\d)/i
const NON_FOOTNOTE_FRAGMENT_PATTERN = /^(?:ch|chap|chapter|sec|sect|section|part|pt|toc|nav|fig|figure|tbl|table|img|image|app|appendix|page|pg)[-_]?\d+(?:[-_]\d+)?$/i
const SHORT_NUMBERED_FRAGMENT_PATTERN = /^[a-z]{0,4}[-_]?\d{1,6}(?:[-_][a-z]{0,3}\d{1,4})?$/i

const TOC_TYPES = ['toc', 'landmarks', 'page-list', 'loi', 'lot']
const TOC_ROLES = ['doc-toc', 'doc-pagelist', 'navigation']
const TOC_TOKEN_PATTERN = /^(?:toc|toc[-_].+|.+[-_]toc|table[-_]of[-_]contents|calibre[-_]toc(?:[-_].+)?)$/i

const normalizeMarkerText = text => (text ?? '').replace(/[\u00A0\u200B\uFEFF\u3000]/g, ' ').trim()

const isFootnoteMarkerText = text => FOOTNOTE_MARKER_PATTERN.test(text)

const isInsideNavOrToc = el => {
    for (let cur = el?.parentElement; cur; cur = cur.parentElement) {
        if (cur.matches?.('nav')) return true
        const types = getTypes(cur)
        if (TOC_TYPES.some(t => types.has(t))) return true
        const roles = getRoles(cur)
        if (TOC_ROLES.some(r => roles.has(r))) return true
        const id = cur.getAttribute?.('id') ?? cur.id ?? ''
        if (id && TOC_TOKEN_PATTERN.test(id.trim())) return true
        const cls = cur.getAttribute?.('class') ?? cur.className ?? ''
        if (typeof cls === 'string' && cls.trim()) {
            const tokens = cls.trim().split(/\s+/)
            if (tokens.some(token => TOC_TOKEN_PATTERN.test(token))) return true
        }
    }
    return false
}

const getHrefFragment = (a, explicitHref) => {
    const raw = (explicitHref ?? a?.getAttribute?.('href') ?? a?.href ?? '').trim()
    if (!raw || EXTERNAL_PROTOCOL_PATTERN.test(raw)) return null
    const hashIndex = raw.indexOf('#')
    if (hashIndex < 0) return null
    const fragment = raw.slice(hashIndex + 1).trim()
    return fragment || null
}

const isFootnoteMarkerLink = (a, explicitHref) => {
    if (!a || isInsideNavOrToc(a)) return false
    const fragment = getHrefFragment(a, explicitHref)
    if (!fragment) return false
    const text = normalizeMarkerText(a.textContent)
    if (!text) return false
    const hasKeyword = FOOTNOTE_FRAGMENT_KEYWORD_PATTERN.test(fragment)
    if (isFootnoteMarkerText(text)) {
        if (hasKeyword) return true
        if (NON_FOOTNOTE_FRAGMENT_PATTERN.test(fragment)) return false
        return SHORT_NUMBERED_FRAGMENT_PATTERN.test(fragment)
    }
    if (BARE_NOTE_NUMBER_PATTERN.test(text)) {
        return hasKeyword
    }
    return false
}

const refTypes = ['biblioref', 'glossref', 'noteref']
const refRoles = ['doc-biblioref', 'doc-glossref', 'doc-noteref']
export const isFootnoteReference = (a, href) => {
    const types = getTypes(a)
    const roles = getRoles(a)
    return {
        yes: refRoles.some(r => roles.has(r)) || refTypes.some(t => types.has(t)),
        maybe: () => !types.has('backlink') && !roles.has('doc-backlink')
            && (isSuper(a) || (a.children?.length === 1 && isSuper(a.children[0]))
            || isSuper(a.parentElement)
            || isFootnoteMarkerLink(a, href)),
    }
}

const getReferencedType = el => {
    const types = getTypes(el)
    const roles = getRoles(el)
    return roles.has('doc-biblioentry') || types.has('biblioentry') ? 'biblioentry'
        : roles.has('definition') || types.has('glossdef') ? 'definition'
        : roles.has('doc-endnote') || types.has('endnote') || types.has('rearnote') ? 'endnote'
        : roles.has('doc-footnote') || types.has('footnote') ? 'footnote'
        : roles.has('note') || types.has('note') ? 'note' : null
}

const isInline = 'a, span, sup, sub, em, strong, i, b, small, big'
const BACKLINK_TEXT_PATTERN = /^(?:[↩↑⏎↵←▲△]|返回|回正文|back)$/i

const isBreakElement = el => Boolean(el && el.nodeType === 1 && el.matches?.('br, hr'))

const isBacklinkElement = el => {
    if (!el || el.nodeType !== 1) return false
    const types = getTypes(el)
    const roles = getRoles(el)
    if (types.has('backlink') || roles.has('doc-backlink')) return true
    if (el.matches?.('a') && el.getAttribute?.('href')) {
        const text = normalizeMarkerText(el.textContent)
        if (BACKLINK_TEXT_PATTERN.test(text)) return true
    }
    return false
}

const isProseHyperlink = el => {
    if (!el || el.nodeType !== 1 || !el.matches?.('a')) return false
    if (!el.getAttribute?.('href')) return false
    const text = normalizeMarkerText(el.textContent)
    return Boolean(text && !isFootnoteMarkerText(text) && !BARE_NOTE_NUMBER_PATTERN.test(text))
}

const isDistinctAnchorNode = (node, startNode) => {
    if (!node || node === startNode || node.nodeType !== 1) return false
    if (isBacklinkElement(node) || isProseHyperlink(node)) return false
    if (node.id || (node.matches?.('a') && node.getAttribute?.('name'))) return true
    if (node.matches?.(isInline)) {
        const nested = node.querySelector?.('[id], a[name]')
        if (nested && !isBacklinkElement(nested) && !isProseHyperlink(nested)) return true
    }
    return false
}

const hasNonWhitespaceText = node => Boolean(normalizeMarkerText(node?.textContent))

const isMultiNoteContainer = (container, startNode) => {
    if (!container || !startNode || startNode.parentNode !== container) return false
    let sibling = container.firstChild
    while (sibling) {
        if (sibling !== startNode && isDistinctAnchorNode(sibling, startNode)) {
            return true
        }
        sibling = sibling.nextSibling
    }
    return false
}

const createNodeRange = (doc, startNode, endNode) => {
    const range = doc.createRange()
    range.setStartBefore(startNode)
    range.setEndAfter(endNode)
    return range
}

const extractLooseFootnote = (doc, startNode) => {
    const startText = normalizeMarkerText(startNode.textContent)
    let endNode = startNode
    let hasBodyText = false
    let node = startNode.nextSibling

    while (node) {
        if (node.nodeType === 3) {
            if (hasNonWhitespaceText(node)) {
                hasBodyText = true
                endNode = node
            }
            node = node.nextSibling
            continue
        }
        if (node.nodeType !== 1) {
            node = node.nextSibling
            continue
        }
        if (isBreakElement(node)) {
            if (node.matches?.('hr') || hasBodyText) break
            node = node.nextSibling
            continue
        }
        if (isDistinctAnchorNode(node, startNode)) {
            break
        }
        if (node.matches?.(isInline)) {
            if (hasNonWhitespaceText(node)) hasBodyText = true
            endNode = node
            node = node.nextSibling
            continue
        }
        if (hasBodyText) break
        if (!startText) return node
        return createNodeRange(doc, startNode, node)
    }

    if (hasBodyText) {
        return createNodeRange(doc, startNode, endNode)
    }
    if (startText && !isFootnoteMarkerText(startText) && !BARE_NOTE_NUMBER_PATTERN.test(startText)) {
        return startNode
    }
    throw new Error('Failed to extract footnote')
}

export const extractFootnote = (doc, anchor) => {
    let el = anchor(doc)
    if (!el) throw new Error('Failed to extract footnote')
    if (el.startContainer) return el
    let topInline = el
    while (el.matches?.(isInline)) {
        topInline = el
        const parent = el.parentElement
        if (!parent) break
        el = parent
    }
    if (el === doc.body || (topInline !== el && isMultiNoteContainer(el, topInline))) {
        return extractLooseFootnote(doc, topInline)
    }
    return el
}

export class FootnoteHandler extends EventTarget {
    detectFootnotes = true
    #showFragment(book, { index, anchor }, href) {
        const view = document.createElement('foliate-view')
        return new Promise((resolve, reject) => {
            view.addEventListener('load', e => {
                try {
                    const { doc } = e.detail
                    const el = anchor(doc)
                    const type = getReferencedType(el)
                    const hidden = el?.matches?.('aside') && type === 'footnote'
                    if (el) {
                        const range = el.startContainer ? el : doc.createRange()
                        if (!el.startContainer) {
                            if (el.matches('li, aside')) range.selectNodeContents(el)
                            else range.selectNode(el)
                        }
                        const frag = range.extractContents()
                        doc.body.replaceChildren()
                        doc.body.appendChild(frag)
                    }
                    const detail = { view, href, type, hidden, target: el }
                    this.dispatchEvent(new CustomEvent('render', { detail }))
                    resolve()
                } catch (e) {
                    reject(e)
                }
            })
            view.open(book)
                .then(() => this.dispatchEvent(new CustomEvent('before-render', { detail: { view } })))
                .then(() => view.goTo(index))
                .catch(reject)
        })
    }
    handle(book, e) {
        const { a, href } = e.detail
        const { yes, maybe } = isFootnoteReference(a, href)
        if (yes) {
            e.preventDefault()
            return Promise.resolve(book.resolveHref(href)).then(target =>
                this.#showFragment(book, target, href))
        }
        else if (this.detectFootnotes && maybe()) {
            e.preventDefault()
            return Promise.resolve(book.resolveHref(href)).then(({ index, anchor }) => {
                const target = { index, anchor: doc => extractFootnote(doc, anchor) }
                return this.#showFragment(book, target, href)
            })
        }
    }
}
