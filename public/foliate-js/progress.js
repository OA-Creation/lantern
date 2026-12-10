// assign a unique ID for each TOC item
const assignIDs = toc => {
    let id = 0
    const assignID = item => {
        item.id = id++
        if (item.subitems) for (const subitem of item.subitems) assignID(subitem)
    }
    for (const item of toc) assignID(item)
    return toc
}

const flatten = items => items
    .map(item => item.subitems?.length
        ? [item, flatten(item.subitems)].flat()
        : item)
    .flat()

export class TOCProgress {
    async init({ toc, ids, splitHref, getFragment }) {
        assignIDs(toc)
        const items = flatten(toc)
        const grouped = new Map()
        for (const [i, item] of items.entries()) {
            const [id, fragment] = await splitHref(item?.href) ?? []
            const value = { fragment, item }
            if (grouped.has(id)) grouped.get(id).items.push(value)
            else grouped.set(id, { prev: items[i - 1], items: [value] })
        }
        const map = new Map()
        for (const [i, id] of ids.entries()) {
            if (grouped.has(id)) map.set(id, grouped.get(id))
            else map.set(id, map.get(ids[i - 1]))
        }
        this.ids = ids
        this.map = map
        this.getFragment = getFragment
    }
    getProgress(index, range) {
        if (!this.ids) return
        const id = this.ids[index]
        const obj = this.map.get(id)
        if (!obj) return null
        const { prev, items } = obj
        if (!items) return prev
        if (!range || items.length === 1 && !items[0].fragment) return items[0].item

        const doc = range.startContainer.getRootNode()
        for (const [i, { fragment }] of items.entries()) {
            const el = this.getFragment(doc, fragment)
            if (!el) continue
            if (range.comparePoint(el, 0) > 0)
                return (items[i - 1]?.item ?? prev)
        }
        return items[items.length - 1].item
    }
}

const clampUnit = x => Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0

export class SectionProgress {
    constructor(sections, sizePerLoc, sizePerTimeUnit) {
        this.sizes = sections.map(s => s.linear != 'no' && s.size > 0 ? s.size : 0)
        this.sizePerLoc = sizePerLoc
        this.sizePerTimeUnit = sizePerTimeUnit
        this.sizeTotal = this.sizes.reduce((a, b) => a + b, 0)
        this.sectionFractions = this.#getSectionFractions()
    }
    #getSectionFractions() {
        const { sizeTotal, sizes } = this
        const results = [0]
        if (!(sizeTotal > 0)) {
            const count = sizes.length
            if (count > 0) {
                for (let i = 1; i <= count; i++) results.push(i / count)
            }
            return results
        }
        let sum = 0
        for (const size of sizes) results.push((sum += size) / sizeTotal)
        return results
    }
    // get progress given index of and fractions within a section
    getProgress(index, fractionInSection, pageFraction = 0) {
        const { sizes, sizePerLoc, sizePerTimeUnit, sizeTotal } = this
        const safeFraction = clampUnit(fractionInSection)
        const safePageFraction = clampUnit(pageFraction)
        const count = sizes.length
        const safeIndex = Number.isFinite(index)
            ? Math.max(0, Math.min(Math.max(0, count - 1), Math.trunc(index)))
            : 0
        const sizeInSection = sizes[safeIndex] ?? 0
        const sizeBefore = sizes.slice(0, safeIndex).reduce((a, b) => a + b, 0)
        const size = sizeBefore + safeFraction * sizeInSection
        const nextSize = sizeTotal > 0
            ? Math.min(sizeTotal, size + safePageFraction * sizeInSection)
            : 0
        const remainingTotal = Math.max(0, sizeTotal - size)
        const remainingSection = (1 - safeFraction) * sizeInSection
        const fraction = sizeTotal > 0
            ? clampUnit(nextSize / sizeTotal)
            : (count > 0 ? clampUnit((safeIndex + Math.min(1, safeFraction + safePageFraction)) / count) : 0)
        return {
            fraction,
            section: {
                current: safeIndex,
                total: count,
            },
            location: {
                current: Math.floor(size / sizePerLoc),
                next: Math.floor(nextSize / sizePerLoc),
                total: Math.ceil(sizeTotal / sizePerLoc),
            },
            time: {
                section: remainingSection / sizePerTimeUnit,
                total: remainingTotal / sizePerTimeUnit,
            },
        }
    }
    // the inverse of `getProgress`
    // get index of and fraction in section based on total fraction
    getSection(fraction) {
        if (!Number.isFinite(fraction) || fraction <= 0) return [0, 0]
        const count = this.sizes.length
        if (count === 0) return [0, 0]
        if (fraction >= 1) return [count - 1, 1]
        const { sizeTotal } = this
        if (!(sizeTotal > 0)) {
            const scaled = fraction * count
            const index = Math.min(count - 1, Math.floor(scaled))
            return [index, scaled - index]
        }
        fraction = fraction + Number.EPSILON
        let index = this.sectionFractions.findIndex(x => x > fraction) - 1
        if (index < 0) return [0, 0]
        while (index < count - 1 && !this.sizes[index]) index++
        const sectionSize = this.sizes[index]
        if (!(sectionSize > 0)) return [index, 0]
        const fractionInSection = (fraction - this.sectionFractions[index])
            / (sectionSize / sizeTotal)
        return [index, clampUnit(fractionInSection)]
    }
}
