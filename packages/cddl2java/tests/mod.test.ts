import fs from 'node:fs/promises'
import os from 'node:os'
import url from 'node:url'
import path from 'node:path'
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { rimraf } from 'rimraf'

import cli from '../src/cli.js'
import { transform } from '../src/index.js'

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))
const fixturesDir = path.join(__dirname, '__fixtures__')
const outputDir = path.join(__dirname, '__output__')
// TODO: must point to examples/webdrvier/all.cddl
const bidiFile = path.join(__dirname, 'bidi.cddl')

const files = await findJavaFiles(fixturesDir)

describe('validate java transformation', () => {
    const exitFn = process.exit.bind(process)

    beforeAll(async () => {
        process.exit = vi.fn() as unknown as typeof process.exit
        rimraf.sync(outputDir)
        await cli([bidiFile, outputDir])
    })

    afterAll(() => {
        process.exit = exitFn
    })

    for (const file of files) {
        const filePath = file.slice(fixturesDir.length)
        it(filePath, async () => {
            const expected = (await fs.readFile(path.join(fixturesDir, filePath), 'utf-8')).toString()
            const actual = (await fs.readFile(path.join(outputDir, filePath), 'utf-8')).toString()
            expect(actual).toBe(expected)
        })
    }

    it('merges range-keyed map entries at the top level of asMap() without an entries wrapper key', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cddl2java-range-'))
        try {
            const cddlPath = path.join(tmpDir, 'range.cddl')
            const outDir = path.join(tmpDir, 'out')
            await fs.writeFile(
                cddlPath,
                [
                    'example.RangeOnly = {',
                    '  * 3..255 => bool',
                    '}',
                    '',
                    'example.MixedParams = {',
                    '  name: text,',
                    '  * 3..255 => bool',
                    '}',
                    ''
                ].join('\n'),
                'utf-8'
            )

            await transform(cddlPath, outDir)

            const rangeOnly = await fs.readFile(path.join(outDir, 'Example', 'RangeOnly.java'), 'utf-8')
            expect(rangeOnly).toContain('public Map<Object, Object> asMap()')
            expect(rangeOnly).toContain('toReturn.putAll(this.entries);')
            expect(rangeOnly).not.toContain('toReturn.put("entries"')

            const mixedParams = await fs.readFile(path.join(outDir, 'Example', 'MixedParams.java'), 'utf-8')
            expect(mixedParams).toContain('public Map<Object, Object> asMap()')
            expect(mixedParams).toContain('toReturn.put("name", this.name);')
            expect(mixedParams).toContain('toReturn.putAll(this.entries);')
            expect(mixedParams).not.toContain('toReturn.put("entries"')
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('generates valid Java identifiers and preserves numeric keys in asMap() for numeric literal keys', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cddl2java-numeric-'))
        try {
            const cddlPath = path.join(tmpDir, 'numeric.cddl')
            const outDir = path.join(tmpDir, 'out')
            await fs.writeFile(
                cddlPath,
                [
                    'example.NumericParams = {',
                    '  0: bool,',
                    '  -0.0: bool,',
                    '  -1: text,',
                    '  1.5: text,',
                    '  Key0: text,',
                    '  "café": bool,',
                    '  entries: text,',
                    '  * 0.0..1.0 => bool,',
                    '  * 2..5 => bool',
                    '}',
                    '',
                    'example.NumericResult = {',
                    '  0: bool,',
                    '  * 3..5 => bool',
                    '}',
                    ''
                ].join('\n'),
                'utf-8'
            )

            await transform(cddlPath, outDir)

            const paramsJava = await fs.readFile(path.join(outDir, 'Example', 'NumericParams.java'), 'utf-8')
            expect(paramsJava).toContain('private final Boolean key0_2;')
            expect(paramsJava).toContain('public Boolean getKey0_2()')
            expect(paramsJava).toContain('public String getKey0()')
            expect(paramsJava).toContain('private final Boolean keyNeg0;')
            expect(paramsJava).toContain('private final String keyNeg1;')
            expect(paramsJava).toContain('private final String key1_5;')
            expect(paramsJava).toContain('private final Map<Double, Boolean> rangeEntries;')
            expect(paramsJava).toContain('private final Map<Long, Boolean> rangeEntries2;')
            expect(paramsJava).toContain('public Map<Object, Object> asMap()')
            expect(paramsJava).toContain('toReturn.put(0L, this.key0_2);')
            expect(paramsJava).toContain('toReturn.put(-0.0d, this.keyNeg0);')
            expect(paramsJava).toContain('toReturn.put(-1L, this.keyNeg1);')
            expect(paramsJava).toContain('toReturn.put(1.5d, this.key1_5);')
            expect(paramsJava).toContain('toReturn.put("Key0", this.Key0);')
            expect(paramsJava).toContain('private final Boolean café;')
            expect(paramsJava).toContain('public Boolean getCafé()')
            expect(paramsJava).toContain('toReturn.put("café", this.café);')

            const resultJava = await fs.readFile(path.join(outDir, 'Example', 'NumericResult.java'), 'utf-8')
            expect(resultJava).toContain('public NumericResult(Boolean key0, Map<Long, Boolean> entries)')
            expect(resultJava).toContain('private final Boolean key0;')
            expect(resultJava).toContain('public Boolean getKey0()')

            // Reject unsupported byte-string, non-finite, unsafe integer, and invalid identifier keys clearly
            const badCases: Array<[string, string, string]> = [
                ['bytes.cddl', "example.BytesParams = { h'0102': bool }\n", 'Unsupported byte-string key'],
                ['inf.cddl', 'example.InfParams = { 1e999: bool }\n', 'Unsupported non-finite numeric key'],
                ['big.cddl', 'example.BigParams = { 9007199254740993: bool }\n', 'Unsupported out-of-range integer key'],
                ['bad-id.cddl', 'example.BadIdParams = { "0": bool }\n', 'not a valid Java identifier']
            ]
            for (const [name, content, expectedErr] of badCases) {
                const p = path.join(tmpDir, name)
                await fs.writeFile(p, content, 'utf-8')
                await expect(transform(p, path.join(tmpDir, `out-${name}`))).rejects.toThrow(expectedErr)
            }
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })
})

/**
 * Find all .java files in a directory recursively
 * @param {string} directoryPath - The directory to search in
 * @param {Array} fileList - Array to collect the found files
 * @returns {Array} List of .java files with their full paths
 */
async function findJavaFiles(directoryPath: string, fileList: string[] = []) {
    // Read all items in the directory
    const items = await fs.readdir(directoryPath)

    // Process each item
    for (const item of items) {
        const itemPath = path.join(directoryPath, item)
        const stats = await fs.stat(itemPath)

        if (stats.isDirectory()) {
            // If it's a directory, recursively search inside it
            await findJavaFiles(itemPath, fileList)
        } else if (stats.isFile() && path.extname(item) === '.java') {
            // If it's a .java file, add it to our list
            fileList.push(itemPath)
        }
    }

    return fileList
}
