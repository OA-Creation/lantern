// length for context in excerpts
const CONTEXT_LENGTH = 50

const normalizeWhitespace = str => str.replace(/\s+/g, ' ')

const makeExcerpt = (strs, { startIndex, startOffset, endIndex, endOffset }) => {
    const start = strs[startIndex]
    const end = strs[endIndex]
    const match = startIndex === endIndex
        ? start.slice(startOffset, endOffset)
        : start.slice(startOffset)
            + strs.slice(startIndex + 1, endIndex).join('')
            + end.slice(0, endOffset)
    const trimmedStart = normalizeWhitespace(start.slice(0, startOffset)).trimStart()
    const trimmedEnd = normalizeWhitespace(end.slice(endOffset)).trimEnd()
    const ellipsisPre = trimmedStart.length < CONTEXT_LENGTH ? '' : '…'
    const ellipsisPost = trimmedEnd.length < CONTEXT_LENGTH ? '' : '…'
    const pre = `${ellipsisPre}${trimmedStart.slice(-CONTEXT_LENGTH)}`
    const post = `${trimmedEnd.slice(0, CONTEXT_LENGTH)}${ellipsisPost}`
    return { pre, match, post }
}

const simpleSearch = function* (strs, query, options = {}) {
    const { locales = 'en', sensitivity } = options
    const matchCase = sensitivity === 'variant'
    const haystack = strs.join('')
    const lowerHaystack = matchCase ? haystack : haystack.toLocaleLowerCase(locales)
    const needle = matchCase ? query : query.toLocaleLowerCase(locales)
    const needleLength = needle.length
    let index = -1
    let strIndex = -1
    let sum = 0
    do {
        index = lowerHaystack.indexOf(needle, index + 1)
        if (index > -1) {
            while (sum <= index) sum += strs[++strIndex].length
            const startIndex = strIndex
            const startOffset = index - (sum - strs[strIndex].length)
            const end = index + needleLength
            while (sum <= end) sum += strs[++strIndex].length
            const endIndex = strIndex
            const endOffset = end - (sum - strs[strIndex].length)
            const range = { startIndex, startOffset, endIndex, endOffset }
            yield { range, excerpt: makeExcerpt(strs, range) }
        }
    } while (index > -1)
}

const isASCII = code => code >= 0x20 && code <= 0x7e
const isHan = code => code >= 0x4e00 && code <= 0x9fff

// LANTERN: characters that never join a neighbour from this same set into one
// grapheme: tab, newline, ASCII, accented Latin, Greek and Cyrillic letters,
// curly quotes, dashes, ellipsis, kana, Chinese characters and their
// punctuation. Two in a row always break between them, so the first is read
// straight from the string and `Intl.Segmenter` only sees what lies between.
const isLone = code => isASCII(code) || isHan(code) || code === 9 || code === 10
    || code >= 0xc0 && code <= 0x24f
    || code >= 0x370 && code <= 0x482 || code >= 0x1e00 && code <= 0x1eff
    || code >= 0x2010 && code <= 0x2027
    || code >= 0x3000 && code <= 0x3011
    || code >= 0x3041 && code <= 0x3096 || code >= 0x30a1 && code <= 0x30fc
    || code >= 0xff01 && code <= 0xff20

const graphemes = (str, segmenter) => {
    const { length } = str
    let index = 0
    let inner = null
    let innerStart = 0
    // a plain iterator: a generator would be resumed once per character
    return { next() {
        if (inner) {
            const { done, value } = inner.next()
            if (!done) return { done, value:
                { index: innerStart + value.index, segment: value.segment } }
            inner = null
        }
        if (index >= length) return { done: true, value: undefined }
        const loneAt = i => isLone(str.charCodeAt(i))
            && (i + 1 === length || isLone(str.charCodeAt(i + 1)))
        if (loneAt(index)) {
            const value = { index, segment: str[index] }
            index++
            return { done: false, value }
        }
        // up to and including the first of the next such pair: the break after
        // it is certain, the one before it is not (U+0600 joins what follows)
        let end = index + 1
        while (end < length && !loneAt(end)) end++
        if (end < length) end++
        innerStart = index
        inner = segmenter.segment(str.slice(index, end))[Symbol.iterator]()
        index = end
        return this.next()
    } }
}

// LANTERN: most places in a book already differ from the query in their first
// character. In English and Chinese, two ASCII or Chinese characters that differ
// on their own make the whole strings differ, so those places need no full
// comparison. Other languages can read letters together or ignore some (Czech
// "ch", Thai punctuation), so they compare every place as before.
const startFilter = (query, collator) => {
    const comparesAlone = code => isASCII(code) || isHan(code)
    if (!['en', 'zh'].includes(collator.resolvedOptions().locale.split('-')[0])
    || !comparesAlone(query.charCodeAt(0))
    || query.length > 1 && !isLone(query.charCodeAt(1))) return () => false
    const known = new Map()
    return segment => {
        if (segment?.length !== 1 || !comparesAlone(segment.charCodeAt(0))) return false
        let differs = known.get(segment)
        if (differs === undefined)
            known.set(segment, differs = collator.compare(query[0], segment) !== 0)
        return differs
    }
}

const segmenterSearch = function* (strs, query, options = {}) {
    const { locales = 'en', granularity = 'word', sensitivity = 'base' } = options
    let segmenter, collator
    try {
        segmenter = new Intl.Segmenter(locales, { usage: 'search', granularity })
        collator = new Intl.Collator(locales, { sensitivity })
    } catch (e) {
        console.warn(e)
        segmenter = new Intl.Segmenter('en', { usage: 'search', granularity })
        collator = new Intl.Collator('en', { sensitivity })
    }
    const queryLength = Array.from(segmenter.segment(query)).length
    const segmentsOf = str => granularity === 'grapheme'
        ? graphemes(str, segmenter)
        : segmenter.segment(str)[Symbol.iterator]()
    const cannotStart = granularity === 'grapheme'
        ? startFilter(query, collator) : () => false

    // the window is substrArr from `head` on; `shift()` on every step is slow
    const substrArr = []
    let head = 0
    let strIndex = 0
    let segments = segmentsOf(strs[strIndex] ?? '')
    // Kept out of the generator itself, which the engine runs far slower.
    const nextRange = () => {
        while (strIndex < strs.length) {
            while (substrArr.length - head < queryLength) {
                const { done, value } = segments.next()
                if (done) {
                    // the current string is exhausted
                    // move on to the next string
                    strIndex++
                    if (strIndex < strs.length) {
                        segments = segmentsOf(strs[strIndex])
                        continue
                    } else return null
                }
                const { index, segment } = value
                if (segment.length === 1 && isASCII(segment.charCodeAt(0)) && segment !== ' ') {
                    substrArr.push({ strIndex, index, segment })
                    continue
                }
                // ignore formatting characters
                if (!/[^\p{Format}]/u.test(segment)) continue
                // normalize whitespace
                if (/\s/u.test(segment)) {
                    if (substrArr.length === head || substrArr[substrArr.length - 1].segment !== ' ')
                        substrArr.push({ strIndex, index, segment: ' ' })
                    continue
                }
                value.strIndex = strIndex
                substrArr.push(value)
            }
            // drop what the window has moved past, now and then
            if (head === 1024) {
                substrArr.splice(0, head)
                head = 0
            }
            if (cannotStart(substrArr[head]?.segment)) {
                head++
                continue
            }
            let substr = ''
            for (let i = head; i < substrArr.length; i++) substr += substrArr[i].segment
            if (collator.compare(query, substr) === 0) {
                const endIndex = strIndex
                const lastSeg = substrArr[substrArr.length - 1]
                const endOffset = lastSeg.index + lastSeg.segment.length
                const startIndex = substrArr[head].strIndex
                const startOffset = substrArr[head].index
                head++
                return { startIndex, startOffset, endIndex, endOffset }
            }
            head++
        }
        return null
    }
    for (let range = nextRange(); range; range = nextRange())
        yield { range, excerpt: makeExcerpt(strs, range) }
}

export const search = (strs, query, options) => {
    const { granularity = 'grapheme', sensitivity = 'base' } = options
    if (!Intl?.Segmenter || granularity === 'grapheme'
    && (sensitivity === 'variant' || sensitivity === 'accent'))
        return simpleSearch(strs, query, options)
    return segmenterSearch(strs, query, options)
}

export const searchMatcher = (textWalker, opts) => {
    const { defaultLocale, matchCase, matchDiacritics, matchWholeWords, acceptNode } = opts
    return function* (doc, query) {
        const iter = textWalker(doc, function* (strs, makeRange) {
            for (const result of search(strs, query, {
                locales: doc.body.lang || doc.documentElement.lang || defaultLocale || 'en',
                granularity: matchWholeWords ? 'word' : 'grapheme',
                sensitivity: matchDiacritics && matchCase ? 'variant'
                : matchDiacritics && !matchCase ? 'accent'
                : !matchDiacritics && matchCase ? 'case'
                : 'base',
            })) {
                const { startIndex, startOffset, endIndex, endOffset } = result.range
                result.range = makeRange(startIndex, startOffset, endIndex, endOffset)
                yield result
            }
        }, acceptNode)
        for (const result of iter) yield result
    }
}
