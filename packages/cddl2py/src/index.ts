import {
    assertNoGenerics,
    getRangeKeyRange,
    getRegexpPattern,
    isCDDLArray, isGroup, isNamedGroupReference, isLiteralWithValue,
    isNativeTypeWithOperator, isUnNamedProperty, isPropertyReference,
    isRange, isRangeKeyProperty, isFloatRange, isVariable, pascalCase,
    type Assignment, type NativeTypeWithOperator, type PropertyType, type PropertyReference,
    type Property, type Array as CDDLArray, type Operator, type Group,
    type Variable, type Comment, type Tag
} from 'cddl'

import { snakeCase } from './utils.js'
import { pkg, NATIVE_TYPE_MAP } from './constants.js'

export interface TransformOptions {
    pydantic?: boolean
}

interface Context {
    pydantic: boolean
    typingImports: Set<string>
    typingExtensionsImports: Set<string>
    pydanticImports: Set<string>
    definedTypeNames: Set<string>
    assignmentsByName: Map<string, Assignment>
    aliasUnionTypesByName: Map<string, string[]>
}

interface ResolveTypeOptions {
    quoteForwardReferences?: boolean
}

const STRING_RECORD_KEY_TYPES = new Set(['str', 'text', 'tstr'])

export function transform (assignments: Assignment[], options?: TransformOptions): string {
    assertNoGenerics(assignments, 'cddl2py')
    const ctx: Context = {
        pydantic: options?.pydantic ?? false,
        typingImports: new Set(),
        typingExtensionsImports: new Set(),
        pydanticImports: new Set(),
        definedTypeNames: new Set(),
        assignmentsByName: new Map(assignments.map((assignment) => [pascalCase(assignment.Name), assignment] as const)),
        aliasUnionTypesByName: new Map(),
    }

    const blocks: string[] = []
    const orderedAssignments = orderAssignments(assignments)

    for (const assignment of orderedAssignments) {
        const block = generateAssignment(assignment, ctx)
        if (block) {
            blocks.push(block)
        }
        ctx.definedTypeNames.add(pascalCase(assignment.Name))
    }

    return renderOutput(ctx, blocks)
}

function renderOutput (ctx: Context, blocks: string[]): string {
    const lines: string[] = []

    lines.push(`# compiled with https://www.npmjs.com/package/cddl2py v${pkg.version}`)
    lines.push('')
    lines.push('from __future__ import annotations')
    lines.push('')

    if (ctx.typingImports.size > 0) {
        lines.push(`from typing import ${[...ctx.typingImports].sort().join(', ')}`)
    }

    if (ctx.pydantic) {
        if (ctx.pydanticImports.size > 0) {
            lines.push(`from pydantic import ${[...ctx.pydanticImports].sort().join(', ')}`)
        }
    } else if (ctx.typingExtensionsImports.size > 0) {
        lines.push(`from typing_extensions import ${[...ctx.typingExtensionsImports].sort().join(', ')}`)
    }

    if (ctx.typingImports.size > 0 || ctx.pydanticImports.size > 0 || ctx.typingExtensionsImports.size > 0) {
        lines.push('')
    }

    lines.push(blocks.join('\n\n'))
    lines.push('')

    return lines.join('\n')
}

function generateAssignment (assignment: Assignment, ctx: Context): string | null {
    if (isVariable(assignment)) {
        return generateVariable(assignment, ctx)
    }
    if (isGroup(assignment)) {
        return generateGroup(assignment as Group, ctx)
    }
    if (isCDDLArray(assignment)) {
        return generateArrayAssignment(assignment as CDDLArray, ctx)
    }
    return null
}

// ---------------------------------------------------------------------------
// Variable
// ---------------------------------------------------------------------------

function generateVariable (v: Variable, ctx: Context): string {
    const name = pascalCase(v.Name)
    const propTypes = Array.isArray(v.PropertyType) ? v.PropertyType : [v.PropertyType]
    const comments = formatLeadingComments(v.Comments)

    if (propTypes.length === 1 && isRange(propTypes[0])) {
        const range = ((propTypes[0] as NativeTypeWithOperator).Type as PropertyReference).Value
        return `${comments}${name} = ${isFloatRange(range) ? 'float' : 'int'}`
    }

    const types = propTypes.map(t => resolveType(t, ctx, { quoteForwardReferences: true }))

    if (types.length === 1) {
        return `${comments}${name} = ${types[0]}`
    }

    ctx.typingImports.add('Union')
    ctx.aliasUnionTypesByName.set(name, types)
    return `${comments}${name} = Union[${types.join(', ')}]`
}

// ---------------------------------------------------------------------------
// Group
// ---------------------------------------------------------------------------

function generateGroup (group: Group, ctx: Context): string {
    const name = pascalCase(group.Name)
    const properties = group.Properties
    const hasChoices = properties.some(p => Array.isArray(p))
    const comments = formatLeadingComments(group.Comments)

    if (hasChoices) {
        return comments + generateGroupWithChoices(name, properties, ctx)
    }

    const props = properties as Property[]
    const extraItemsType = getExtraItemsType(props, ctx)

    if (props.length === 1) {
        const prop = props[0]
        const propType = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
        const rangeKey = getRangeKeyRange(prop)
        if (isSinglePropertyMapKey(prop, propType.length)) {
            const keyType = rangeKey !== undefined
                ? (isFloatRange(rangeKey) ? 'float' : 'int')
                : NATIVE_TYPE_MAP[prop.Name]
            if (keyType === 'Any') {
                ctx.typingImports.add('Any')
            }
            const valTypes = propType.map((t) => resolveType(t, ctx))
            const valType = valTypes.length === 1
                ? valTypes[0]
                : (ctx.typingImports.add('Union'), `Union[${valTypes.join(', ')}]`)
            return `${comments}${name} = dict[${keyType}, ${valType}]`
        }
    }

    const mixins = props.filter(isUnNamedProperty)
    const ownProps = props.filter(p => !isUnNamedProperty(p) && !isExtensibleRecordProperty(p))

    const simpleMixinBases: string[] = []
    const unionMixinGroups: string[][] = []

    for (const mixin of mixins) {
        if (Array.isArray(mixin.Type) && mixin.Type.length > 1) {
            const unionTypes = mixin.Type.map(t => resolveType(t, ctx))
            unionMixinGroups.push(unionTypes)
        } else {
            const typeVal = Array.isArray(mixin.Type) ? mixin.Type[0] : mixin.Type
            const mixinTarget = resolveMixinTarget(typeVal, ctx)
            if (mixinTarget) {
                if (mixinTarget.kind === 'union') {
                    unionMixinGroups.push(mixinTarget.types)
                } else {
                    simpleMixinBases.push(mixinTarget.type)
                }
            } else if (isGroup(typeVal) && !isNamedGroupReference(typeVal) && (typeVal as Group).Properties) {
                const inlineGroup = typeVal as Group
                const inlineProps = inlineGroup.Properties as Property[]
                const inlineMixinBases: string[] = []
                for (const p of inlineProps) {
                    if (isUnNamedProperty(p)) {
                        const innerType = Array.isArray(p.Type) ? p.Type[0] : p.Type
                        if (isNamedGroupReference(innerType)) {
                            inlineMixinBases.push(pascalCase(innerType.Value))
                        }
                    }
                }
                simpleMixinBases.push(...inlineMixinBases)
            }
        }
    }

    if (unionMixinGroups.length > 0) {
        return comments + generateGroupWithUnionMixins(name, simpleMixinBases, unionMixinGroups, ownProps, extraItemsType, ctx)
    }

    return comments + generateClass(name, simpleMixinBases, ownProps, ctx, extraItemsType)
}

function generateGroupWithChoices (name: string, properties: (Property | Property[])[], ctx: Context): string {
    const blocks: string[] = []
    const unionTypes: string[] = []
    let variantIndex = 0

    for (let i = 0; i < properties.length; i++) {
        const prop = properties[i]

        if (Array.isArray(prop)) {
            const choiceOptions = [...prop]
            const nextProp = properties[i + 1]
            if (nextProp && !Array.isArray(nextProp)) {
                choiceOptions.push(nextProp)
                i++
            }

            for (const option of choiceOptions) {
                const typeVal = Array.isArray(option.Type) ? option.Type[0] : option.Type

                if (isUnNamedProperty(option)) {
                    if (isNamedGroupReference(typeVal)) {
                        unionTypes.push(pascalCase(typeVal.Value as string))
                    } else {
                        unionTypes.push(resolveType(typeVal, ctx))
                    }
                } else {
                    const variantName = `_${name}Variant${variantIndex}`
                    variantIndex++
                    blocks.push(generateClass(variantName, [], [option], ctx))
                    unionTypes.push(variantName)
                }
            }
        } else if (isUnNamedProperty(prop)) {
            const typeVal = Array.isArray(prop.Type) ? prop.Type[0] : prop.Type
            if (isNamedGroupReference(typeVal)) {
                unionTypes.push(pascalCase(typeVal.Value as string))
            } else if (Array.isArray(prop.Type) && prop.Type.length > 1) {
                for (const t of prop.Type) {
                    unionTypes.push(resolveType(t, ctx))
                }
            } else {
                unionTypes.push(resolveType(typeVal, ctx))
            }
        } else {
            const variantName = `_${name}Variant${variantIndex}`
            variantIndex++
            blocks.push(generateClass(variantName, [], [prop], ctx))
            unionTypes.push(variantName)
        }
    }

    if (unionTypes.length === 1) {
        blocks.push(`${name} = ${unionTypes[0]}`)
    } else {
        ctx.typingImports.add('Union')
        ctx.aliasUnionTypesByName.set(name, unionTypes)
        blocks.push(`${name} = Union[${unionTypes.join(', ')}]`)
    }

    return blocks.join('\n\n')
}

function generateGroupWithUnionMixins (
    name: string,
    simpleBases: string[],
    unionGroups: string[][],
    ownProps: Property[],
    extraItemsType: string | undefined,
    ctx: Context
): string {
    if (ownProps.length === 0 && simpleBases.length === 0) {
        const allTypes = unionGroups.flat()
        if (allTypes.length === 1) {
            return `${name} = ${allTypes[0]}`
        }
        ctx.typingImports.add('Union')
        return `${name} = Union[${allTypes.join(', ')}]`
    }

    const blocks: string[] = []
    const variantNames: string[] = []

    if (unionGroups.length === 1) {
        const unionTypes = unionGroups[0]

        if (ownProps.length > 0) {
            const baseName = `_${name}Fields`
            blocks.push(generateClass(baseName, [], ownProps, ctx, extraItemsType))

            for (let i = 0; i < unionTypes.length; i++) {
                const variantName = `_${name}Variant${i}`
                variantNames.push(variantName)
                const bases = [baseName, unionTypes[i], ...simpleBases]
                blocks.push(generateClass(variantName, bases, [], ctx))
            }
        } else {
            for (let i = 0; i < unionTypes.length; i++) {
                const variantName = `_${name}Variant${i}`
                variantNames.push(variantName)
                const bases = [unionTypes[i], ...simpleBases]
                blocks.push(generateClass(variantName, bases, [], ctx, extraItemsType))
            }
        }
    } else {
        const allTypes = [...simpleBases, ...unionGroups.flat()]
        ctx.typingImports.add('Union')
        blocks.push(`${name} = Union[${allTypes.join(', ')}]`)
        return blocks.join('\n\n')
    }

    ctx.typingImports.add('Union')
    ctx.aliasUnionTypesByName.set(name, variantNames)
    blocks.push(`${name} = Union[${variantNames.join(', ')}]`)

    return blocks.join('\n\n')
}

// ---------------------------------------------------------------------------
// Array
// ---------------------------------------------------------------------------

function generateArrayAssignment (arr: CDDLArray, ctx: Context): string {
    const name = pascalCase(arr.Name)
    const comments = formatLeadingComments(arr.Comments)

    const values = arr.Values
    if (values.length === 0) {
        ctx.typingImports.add('Any')
        return `${comments}${name} = list[Any]`
    }

    const firstVal = values[0]

    if (Array.isArray(firstVal)) {
        const options = firstVal.map(p => {
            const t = Array.isArray(p.Type) ? p.Type[0] : p.Type
            return resolveType(t, ctx, { quoteForwardReferences: true })
        })
        if (options.length === 1) {
            return `${comments}${name} = list[${options[0]}]`
        }
        ctx.typingImports.add('Union')
        return `${comments}${name} = list[Union[${options.join(', ')}]]`
    }

    const firstType = firstVal.Type
    const types = Array.isArray(firstType) ? firstType : [firstType]

    if (types.length === 1 && isCDDLArray(types[0])) {
        const innerArr = types[0] as CDDLArray
        const innerVal = innerArr.Values[0] as Property
        const innerTypes = Array.isArray(innerVal.Type) ? innerVal.Type : [innerVal.Type]
        const typeStrs = innerTypes.map(v => resolveType(v, ctx, { quoteForwardReferences: true }))

        if (typeStrs.length === 1) {
            return `${comments}${name} = list[${typeStrs[0]}]`
        }
        ctx.typingImports.add('Union')
        return `${comments}${name} = list[Union[${typeStrs.join(', ')}]]`
    }

    const typeStrs = types.map(t => resolveType(t, ctx, { quoteForwardReferences: true }))

    if (typeStrs.length === 1) {
        return `${comments}${name} = list[${typeStrs[0]}]`
    }

    ctx.typingImports.add('Union')
    return `${comments}${name} = list[Union[${typeStrs.join(', ')}]]`
}

// ---------------------------------------------------------------------------
// Class generation (TypedDict or Pydantic BaseModel)
// ---------------------------------------------------------------------------

function generateClass (
    name: string,
    bases: string[],
    props: Property[],
    ctx: Context,
    extraItemsType?: string
): string {
    const lines: string[] = []

    let classDecl: string
    if (ctx.pydantic) {
        ctx.pydanticImports.add('BaseModel')
        const pydanticBases = bases.filter((base) => isModelCompatibleBase(base, ctx))
        if (pydanticBases.length > 0) {
            classDecl = `class ${name}(${pydanticBases.join(', ')}):`
        } else {
            classDecl = `class ${name}(BaseModel):`
        }
    } else {
        ctx.typingExtensionsImports.add('TypedDict')
        const typedDictBases = bases.filter((base) => isModelCompatibleBase(base, ctx))
        const baseList = typedDictBases.length > 0 ? typedDictBases.join(', ') : 'TypedDict'
        classDecl = extraItemsType
            ? `class ${name}(${baseList}, extra_items=${extraItemsType}):`
            : `class ${name}(${baseList}):`
    }

    lines.push(classDecl)

    if (ctx.pydantic && extraItemsType) {
        ctx.pydanticImports.add('ConfigDict')
        ctx.pydanticImports.add('Field')
        lines.push(`    __pydantic_extra__: dict[str, ${extraItemsType}] = Field(init=False)`)
        lines.push(`    model_config = ConfigDict(extra='allow')`)
    }

    if (props.length === 0) {
        if (lines.length === 1) {
            lines.push('    pass')
        }
        return lines.join('\n')
    }

    for (const prop of props) {
        const fieldLine = generateField(prop, ctx)
        if (fieldLine) {
            lines.push(fieldLine)
        }
    }

    if (lines.length === 1) {
        lines.push('    pass')
    }

    return lines.join('\n')
}

function generateField (prop: Property, ctx: Context): string | null {
    if (isUnNamedProperty(prop)) {
        return null
    }

    const propName = snakeCase(prop.Name)
    const cddlTypes: PropertyType[] = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
    const isOptional = prop.Occurrence.n === 0

    let typeStr: string
    const types = cddlTypes.map(t => resolveType(t, ctx))

    if (types.length === 1) {
        typeStr = types[0]
    } else {
        ctx.typingImports.add('Union')
        typeStr = `Union[${types.join(', ')}]`
    }

    const inlineComment = prop.Comments
        .filter((c): c is Comment => Boolean(c) && !c.Leading)
        .map(c => c.Content.trim())
        .join('; ')
    const commentSuffix = inlineComment ? `  # ${inlineComment}` : ''

    let defaultExpr = ''
    if (prop.Operator && prop.Operator.Type === 'default') {
        defaultExpr = formatDefaultValue(prop.Operator)
    }
    for (const t of cddlTypes) {
        if (isPropertyReference(t) && (t as PropertyReference).Operator?.Type === 'default') {
            const val = formatDefaultValue((t as PropertyReference).Operator!)
            if (val) {
                defaultExpr = val
            }
        }
    }

    if (ctx.pydantic) {
        if (isOptional) {
            ctx.typingImports.add('Optional')
            if (defaultExpr) {
                ctx.pydanticImports.add('Field')
                return `    ${propName}: Optional[${typeStr}] = Field(default=${defaultExpr})${commentSuffix}`
            }
            return `    ${propName}: Optional[${typeStr}] = None${commentSuffix}`
        }
        if (defaultExpr) {
            ctx.pydanticImports.add('Field')
            return `    ${propName}: ${typeStr} = Field(default=${defaultExpr})${commentSuffix}`
        }
        return `    ${propName}: ${typeStr}${commentSuffix}`
    }

    if (isOptional) {
        ctx.typingExtensionsImports.add('NotRequired')
        return `    ${propName}: NotRequired[${typeStr}]${commentSuffix}`
    }
    return `    ${propName}: ${typeStr}${commentSuffix}`
}

function isSinglePropertyMapKey (prop: Property, valueCount: number): boolean {
    if (isUnNamedProperty(prop)) {
        return false
    }
    if (isRangeKeyProperty(prop)) {
        return true
    }
    if (typeof prop.KeyType === 'string' && Object.keys(NATIVE_TYPE_MAP).includes(prop.KeyType)) {
        return true
    }
    if (!Object.keys(NATIVE_TYPE_MAP).includes(prop.Name)) {
        return false
    }
    return valueCount === 1 || !prop.HasCut || prop.Occurrence.m === Infinity
}

function isExtensibleRecordProperty (prop: Property): boolean {
    if (isUnNamedProperty(prop)) {
        return false
    }
    if (isRangeKeyProperty(prop)) {
        return true
    }
    return prop.Occurrence.m === Infinity &&
        (!prop.HasCut || typeof prop.KeyType === 'string') &&
        STRING_RECORD_KEY_TYPES.has(prop.Name)
}

function getExtraItemsType (props: Property[], ctx: Context): string | undefined {
    const types = props
        .filter(isExtensibleRecordProperty)
        .flatMap((prop) => {
            const cddlTypes = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
            return cddlTypes.map((type) => resolveType(type, ctx))
        })

    if (types.length === 0) {
        return
    }

    const uniqueTypes = [...new Set(types)]
    if (uniqueTypes.length === 1) {
        return uniqueTypes[0]
    }

    ctx.typingImports.add('Union')
    return `Union[${uniqueTypes.join(', ')}]`
}

function resolveNativeTypeWithOperator (t: NativeTypeWithOperator, ctx: Context): string | undefined {
    if (typeof t.Type !== 'string') {
        return
    }

    const mapped = NATIVE_TYPE_MAP[t.Type]
    if (!mapped) {
        return
    }

    const regexpPattern = getRegexpPattern(t)
    if (!regexpPattern) {
        if (mapped === 'Any') {
            ctx.typingImports.add('Any')
        }
        return mapped
    }

    ctx.typingImports.add('Annotated')
    if (ctx.pydantic) {
        ctx.pydanticImports.add('StringConstraints')
        return `Annotated[${mapped}, StringConstraints(pattern=${JSON.stringify(regexpPattern)})]`
    }

    return `Annotated[${mapped}, ${JSON.stringify(regexpPattern)}]`
}

// ---------------------------------------------------------------------------
// Type resolution
// ---------------------------------------------------------------------------

function resolveType (t: PropertyType, ctx: Context, options: ResolveTypeOptions = {}): string {
    if (typeof t === 'string') {
        const mapped = NATIVE_TYPE_MAP[t]
        if (mapped) {
            if (mapped === 'Any') {
                ctx.typingImports.add('Any')
            }
            return mapped
        }
        throw new Error(`Unknown native type: "${t}"`)
    }

    if (isNativeTypeWithOperator(t) && typeof t.Type === 'string') {
        const resolved = resolveNativeTypeWithOperator(t, ctx)
        if (resolved) {
            return resolved
        }
        throw new Error(`Unknown native type with operator: ${JSON.stringify(t)}`)
    }

    if ((t as any).Type && typeof (t as any).Type === 'string' && NATIVE_TYPE_MAP[(t as any).Type]) {
        const mapped = NATIVE_TYPE_MAP[(t as any).Type]
        if (mapped === 'Any') {
            ctx.typingImports.add('Any')
        }
        return mapped
    }

    if (isPropertyReference(t) && (t as PropertyReference).Value === 'null' && !isLiteralWithValue(t)) {
        // a bare `null` reference is the null type; a quoted "null" is a string literal
        return 'None'
    }

    if (isGroup(t)) {
        if (isNamedGroupReference(t)) {
            return formatTypeReference(pascalCase((t as unknown as PropertyReference).Value as string), ctx, options)
        }

        const group = t as unknown as Group
        if (group.Properties) {
            const props = group.Properties

            if (props.some(p => Array.isArray(p))) {
                const choiceTypes: string[] = []
                for (const choice of props) {
                    const subProps = Array.isArray(choice) ? choice : [choice]
                    if (subProps.length === 1 && isUnNamedProperty(subProps[0])) {
                        const subType = Array.isArray(subProps[0].Type) ? subProps[0].Type[0] : subProps[0].Type
                        choiceTypes.push(resolveType(subType as PropertyType, ctx, options))
                        continue
                    }
                    if (subProps.every(isUnNamedProperty)) {
                        const tupleItems = subProps.map(p => {
                            const subType = Array.isArray(p.Type) ? p.Type[0] : p.Type
                            return resolveType(subType as PropertyType, ctx, options)
                        })
                        ctx.typingImports.add('Tuple')
                        choiceTypes.push(`Tuple[${tupleItems.join(', ')}]`)
                        continue
                    }
                }
                if (choiceTypes.length > 1) {
                    ctx.typingImports.add('Union')
                    return `Union[${choiceTypes.join(', ')}]`
                }
                if (choiceTypes.length === 1) {
                    return choiceTypes[0]
                }
            }

            if ((props as Property[]).every(isUnNamedProperty)) {
                const items = (props as Property[]).map(p => {
                    const subType = Array.isArray(p.Type) ? p.Type[0] : p.Type
                    return resolveType(subType as PropertyType, ctx, options)
                })
                if (items.length === 1) {
                    return items[0]
                }
                ctx.typingImports.add('Tuple')
                return `Tuple[${items.join(', ')}]`
            }

            const inlineProp = props.length === 1 ? props[0] as Property : undefined
            const inlineRawTypes = inlineProp
                ? (Array.isArray(inlineProp.Type) ? inlineProp.Type as PropertyType[] : [inlineProp.Type as PropertyType])
                : []
            const inlineRangeKey = inlineProp ? getRangeKeyRange(inlineProp) : undefined
            if (inlineProp && isSinglePropertyMapKey(inlineProp, inlineRawTypes.length)) {
                const keyType = inlineRangeKey !== undefined
                    ? (isFloatRange(inlineRangeKey) ? 'float' : 'int')
                    : NATIVE_TYPE_MAP[inlineProp.Name]
                if (keyType === 'Any') {
                    ctx.typingImports.add('Any')
                }
                const valTypes = inlineRawTypes.map((item) => resolveType(item, ctx, options))
                const valType = valTypes.length === 1
                    ? valTypes[0]
                    : (ctx.typingImports.add('Union'), `Union[${valTypes.join(', ')}]`)
                return `dict[${keyType}, ${valType}]`
            }

            ctx.typingImports.add('Any')
            return 'dict[str, Any]'
        }

        throw new Error(`Unknown group type: ${JSON.stringify(t)}`)
    }

    if (isLiteralWithValue(t)) {
        if (t.IsBytes) {
            return 'bytes'
        }
        ctx.typingImports.add('Literal')
        if (typeof t.Value === 'string') {
            return `Literal["${t.Value}"]`
        }
        if (typeof t.Value === 'number') {
            return `Literal[${t.Value}]`
        }
        if (typeof t.Value === 'boolean') {
            return `Literal[${t.Value ? 'True' : 'False'}]`
        }
        if (typeof t.Value === 'bigint') {
            return `Literal[${t.Value.toString()}]`
        }
        if (t.Value === null) {
            return 'None'
        }
        throw new Error(`Unsupported literal: ${JSON.stringify(t)}`)
    }

    if (isCDDLArray(t)) {
        const arrValues = (t as unknown as CDDLArray).Values
        if (arrValues.length === 0) {
            ctx.typingImports.add('Any')
            return 'list[Any]'
        }
        const firstVal = arrValues[0] as Property
        const innerTypes = Array.isArray(firstVal.Type) ? firstVal.Type : [firstVal.Type]
        const typeStrs = innerTypes.map(v => resolveType(v, ctx, options))

        if (typeStrs.length === 1) {
            return `list[${typeStrs[0]}]`
        }
        ctx.typingImports.add('Union')
        return `list[Union[${typeStrs.join(', ')}]]`
    }

    if (isRange(t)) {
        const range = ((t as NativeTypeWithOperator).Type as PropertyReference).Value
        return isFloatRange(range) ? 'float' : 'int'
    }

    if (isPropertyReference(t) && (t as PropertyReference).Type === 'range') {
        return isFloatRange((t as PropertyReference).Value) ? 'float' : 'int'
    }

    if (isNativeTypeWithOperator(t)) {
        if (Array.isArray(t.Type) && t.Type.length > 0) {
            const members = t.Type.map((item) => resolveType(item, ctx, options))
            if (members.length === 1) {
                return members[0]
            }
            ctx.typingImports.add('Union')
            return `Union[${members.join(', ')}]`
        }
        if (!Array.isArray(t.Type)) {
            return resolveType(t.Type as PropertyType, ctx, options)
        }
    }

    if (isPropertyReference(t)) {
        const ref = t as PropertyReference
        if (ref.Type === 'group_array' && typeof ref.Value === 'string') {
            return `list[${formatTypeReference(pascalCase(ref.Value), ctx, options)}]`
        }
        if (ref.Type === 'tag') {
            const tag = ref.Value as Tag
            const mapped = NATIVE_TYPE_MAP[tag.TypePart]
            if (mapped) {
                if (mapped === 'Any') {
                    ctx.typingImports.add('Any')
                }
                return mapped
            }
            return formatTypeReference(pascalCase(tag.TypePart), ctx, options)
        }
    }

    throw new Error(`Unknown type: ${JSON.stringify(t)}`)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatLeadingComments (comments: Array<Comment | null | undefined> = []): string {
    const leading = comments.filter((c): c is Comment => c !== null && c !== undefined && c.Leading)
    if (leading.length === 0) {
        return ''
    }
    return leading.map(c => `# ${c.Content}`).join('\n') + '\n'
}

function formatTypeReference (typeName: string, ctx: Context, options: ResolveTypeOptions): string {
    if (!options.quoteForwardReferences || ctx.definedTypeNames.has(typeName)) {
        return typeName
    }

    return `"${typeName}"`
}

function decodeByteStringLiteral (literal: string): Buffer | null {
    const lower = literal.toLowerCase()
    if (lower.startsWith("h'") && literal.endsWith("'")) {
        const hex = literal.slice(2, -1).replace(/\s+/g, '')
        if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
            return null
        }
        return Buffer.from(hex, 'hex')
    }
    if (lower.startsWith("b64'") && literal.endsWith("'")) {
        const raw = literal.slice(4, -1).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
        if (
            raw.length % 4 === 1 ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) ||
            (raw.includes('=') && raw.length % 4 !== 0)
        ) {
            return null
        }
        const padLength = (4 - (raw.length % 4)) % 4
        return Buffer.from(raw + '='.repeat(padLength), 'base64')
    }
    if (literal.startsWith("'") && literal.endsWith("'")) {
        return Buffer.from(literal.slice(1, -1), 'utf8')
    }
    return null
}

function formatPythonBytesLiteral (bytes: Buffer): string {
    let body = ''
    for (const byte of bytes) {
        if (byte === 0x5c) {
            body += '\\\\'
        } else if (byte === 0x22) {
            body += '\\"'
        } else if (byte === 0x09) {
            body += '\\t'
        } else if (byte === 0x0a) {
            body += '\\n'
        } else if (byte === 0x0d) {
            body += '\\r'
        } else if (byte >= 0x20 && byte <= 0x7e) {
            body += String.fromCharCode(byte)
        } else {
            body += `\\x${byte.toString(16).padStart(2, '0')}`
        }
    }
    return `b"${body}"`
}

function formatDefaultValue (operator: Operator): string {
    if (operator.Type !== 'default') {
        return ''
    }

    const val = operator.Value
    if (val === 'null') {
        return 'None'
    }

    const ref = val as PropertyReference
    if (ref.Type === 'literal') {
        if (ref.IsBytes && typeof ref.Value === 'string') {
            const bytes = decodeByteStringLiteral(ref.Value)
            return bytes ? formatPythonBytesLiteral(bytes) : ''
        }
        if (typeof ref.Value === 'string') {
            return `"${ref.Value}"`
        }
        if (typeof ref.Value === 'number') {
            return String(ref.Value)
        }
        if (typeof ref.Value === 'boolean') {
            return ref.Value ? 'True' : 'False'
        }
    }

    return ''
}

function orderAssignments (assignments: Assignment[]): Assignment[] {
    const assignmentsByName = new Map(
        assignments.map((assignment) => [pascalCase(assignment.Name), assignment] as const)
    )
    const ordered: Assignment[] = []
    const visited = new Set<string>()
    const visiting = new Set<string>()

    function visit (assignment: Assignment) {
        const name = pascalCase(assignment.Name)
        if (visited.has(name) || visiting.has(name)) {
            return
        }

        visiting.add(name)
        for (const dependencyName of getHardDependencies(assignment, assignmentsByName)) {
            const dependency = assignmentsByName.get(dependencyName)
            if (dependency) {
                visit(dependency)
            }
        }
        visiting.delete(name)
        visited.add(name)
        ordered.push(assignment)
    }

    for (const assignment of assignments) {
        visit(assignment)
    }

    return ordered
}

function getHardDependencies (assignment: Assignment, assignmentsByName: Map<string, Assignment>): string[] {
    if (isVariable(assignment)) {
        const propTypes = Array.isArray(assignment.PropertyType)
            ? assignment.PropertyType
            : [assignment.PropertyType]
        const deps = new Set<string>()
        for (const t of propTypes) {
            for (const ref of getTypeReferences(t)) {
                if (assignmentsByName.has(ref)) {
                    deps.add(ref)
                }
            }
        }
        return [...deps]
    }

    if (isCDDLArray(assignment)) {
        const arr = assignment as CDDLArray
        const deps = new Set<string>()
        for (const val of arr.Values) {
            const properties = Array.isArray(val) ? val : [val]
            for (const prop of properties) {
                const types = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
                for (const t of types) {
                    for (const ref of getTypeReferences(t)) {
                        if (assignmentsByName.has(ref)) {
                            deps.add(ref)
                        }
                    }
                }
            }
        }
        return [...deps]
    }

    if (!isGroup(assignment)) {
        return []
    }

    const deps = new Set<string>()
    const properties = assignment.Properties
    const hasChoices = properties.some(p => Array.isArray(p))

    for (const propertyOrChoice of properties) {
        const props = Array.isArray(propertyOrChoice) ? propertyOrChoice : [propertyOrChoice]
        for (const property of props) {
            if (!isUnNamedProperty(property)) {
                continue
            }

            for (const dependency of getMixinDependencies(property.Type, assignmentsByName)) {
                deps.add(dependency)
            }
        }
    }

    if (!hasChoices) {
        const props = properties as Property[]

        if (props.length === 1) {
            const propType = Array.isArray(props[0].Type) ? props[0].Type : [props[0].Type]
            if (isSinglePropertyMapKey(props[0], propType.length)) {
                for (const t of propType) {
                    for (const ref of getTypeReferences(t)) {
                        if (assignmentsByName.has(ref)) {
                            deps.add(ref)
                        }
                    }
                }
            }
        }

        for (const prop of props) {
            if (isExtensibleRecordProperty(prop)) {
                const cddlTypes = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
                for (const t of cddlTypes) {
                    for (const ref of getTypeReferences(t)) {
                        if (assignmentsByName.has(ref)) {
                            deps.add(ref)
                        }
                    }
                }
            }
        }
    }

    return [...deps]
}

function getTypeReferences (t: PropertyType): string[] {
    if (typeof t === 'string') {
        return []
    }

    if (isNamedGroupReference(t)) {
        return [pascalCase((t as unknown as PropertyReference).Value as string)]
    }

    if (isPropertyReference(t)) {
        const ref = t as PropertyReference
        if ((ref.Type === 'group' || ref.Type === 'group_array') && typeof ref.Value === 'string') {
            return [pascalCase(ref.Value)]
        }
        if (ref.Type === 'tag') {
            const tag = ref.Value as Tag
            if (!NATIVE_TYPE_MAP[tag.TypePart]) {
                return [pascalCase(tag.TypePart)]
            }
        }
        return []
    }

    if (isNativeTypeWithOperator(t)) {
        if (Array.isArray(t.Type)) {
            return t.Type.flatMap((item) => getTypeReferences(item))
        }
        return getTypeReferences(t.Type as PropertyType)
    }

    if (isGroup(t) && !isNamedGroupReference(t) && (t as unknown as Group).Properties) {
        const refs: string[] = []
        const group = t as unknown as Group
        for (const prop of group.Properties) {
            const subProps = Array.isArray(prop) ? prop : [prop]
            for (const p of subProps) {
                const types = Array.isArray(p.Type) ? p.Type : [p.Type]
                for (const subType of types) {
                    refs.push(...getTypeReferences(subType))
                }
            }
        }
        return refs
    }

    if (isCDDLArray(t)) {
        const refs: string[] = []
        const arr = t as unknown as CDDLArray
        for (const val of arr.Values) {
            const subProps = Array.isArray(val) ? val : [val]
            for (const prop of subProps) {
                const types = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
                for (const subType of types) {
                    refs.push(...getTypeReferences(subType))
                }
            }
        }
        return refs
    }

    return []
}

function getMixinDependencies (type: Property['Type'], assignmentsByName: Map<string, Assignment>): string[] {
    const deps = new Set<string>()
    const values = Array.isArray(type) ? type : [type]

    for (const value of values) {
        if (isNamedGroupReference(value)) {
            for (const dependency of getNamedMixinDependencies(pascalCase(value.Value as string), assignmentsByName)) {
                deps.add(dependency)
            }
            continue
        }

        if (isNativeTypeWithOperator(value)) {
            for (const dependency of getMixinDependencies(value.Type as Property['Type'], assignmentsByName)) {
                deps.add(dependency)
            }
            continue
        }

        if (isGroup(value) && !isNamedGroupReference(value) && value.Properties) {
            for (const property of value.Properties) {
                if (Array.isArray(property)) {
                    for (const choice of property) {
                        if (isUnNamedProperty(choice)) {
                            for (const dependency of getMixinDependencies(choice.Type, assignmentsByName)) {
                                deps.add(dependency)
                            }
                        }
                    }
                    continue
                }

                if (!isUnNamedProperty(property)) {
                    continue
                }

                for (const dependency of getMixinDependencies(property.Type, assignmentsByName)) {
                    deps.add(dependency)
                }
            }
        }
    }

    return [...deps]
}

function getNamedMixinDependencies (name: string, assignmentsByName: Map<string, Assignment>): string[] {
    const assignment = assignmentsByName.get(name)
    if (!assignment || !isVariable(assignment)) {
        return [name]
    }

    const propertyTypes = Array.isArray(assignment.PropertyType) ? assignment.PropertyType : [assignment.PropertyType]
    const deps = new Set<string>()

    for (const propertyType of propertyTypes) {
        const referencedName = getReferencedMixinName(propertyType)
        if (referencedName) {
            for (const dependency of getNamedMixinDependencies(referencedName, assignmentsByName)) {
                deps.add(dependency)
            }
            continue
        }
    }

    return deps.size > 0 ? [...deps] : [name]
}

function getReferencedMixinName (propertyType: PropertyType): string | undefined {
    if (isNamedGroupReference(propertyType)) {
        return pascalCase(propertyType.Value as string)
    }

    if (isNativeTypeWithOperator(propertyType) && !Array.isArray(propertyType.Type)) {
        return getReferencedMixinName(propertyType.Type as PropertyType)
    }

    return undefined
}

function resolveMixinTarget (
    propertyType: PropertyType,
    ctx: Context
): { kind: 'single', type: string } | { kind: 'union', types: string[] } | null {
    const name = getReferencedMixinName(propertyType)
    if (!name) {
        return null
    }

    const unionTypes = ctx.aliasUnionTypesByName.get(name)
    if (unionTypes && unionTypes.length > 1) {
        return { kind: 'union', types: expandMixinUnionTypes(unionTypes, ctx) }
    }

    const assignment = ctx.assignmentsByName.get(name)
    if (!assignment || !isVariable(assignment)) {
        return { kind: 'single', type: name }
    }

    const propertyTypes = Array.isArray(assignment.PropertyType) ? assignment.PropertyType : [assignment.PropertyType]
    if (propertyTypes.length > 1) {
        return { kind: 'union', types: expandMixinUnionTypes(propertyTypes.map((type) => resolveType(type, ctx)), ctx) }
    }

    const referencedName = getReferencedMixinName(propertyTypes[0])
    if (referencedName) {
        return { kind: 'single', type: referencedName }
    }

    return { kind: 'single', type: name }
}

function expandMixinUnionTypes (types: string[], ctx: Context, seen = new Set<string>()): string[] {
    const expanded: string[] = []

    for (const type of types) {
        if (seen.has(type)) {
            expanded.push(type)
            continue
        }

        const nested = ctx.aliasUnionTypesByName.get(type)
        if (nested && nested.length > 1) {
            seen.add(type)
            expanded.push(...expandMixinUnionTypes(nested, ctx, seen))
            seen.delete(type)
            continue
        }

        expanded.push(type)
    }

    return [...new Set(expanded)]
}

function isModelCompatibleBase (base: string, ctx: Context, seen = new Set<string>()): boolean {
    if (base.startsWith('_')) {
        return true
    }

    if (seen.has(base)) {
        return false
    }

    const assignment = ctx.assignmentsByName.get(base)
    if (!assignment) {
        return false
    }

    if (isGroup(assignment)) {
        return isConcreteGroupBase(assignment)
    }

    if (isCDDLArray(assignment)) {
        return false
    }

    if (!isVariable(assignment)) {
        return false
    }

    const propertyTypes = Array.isArray(assignment.PropertyType) ? assignment.PropertyType : [assignment.PropertyType]
    if (propertyTypes.length !== 1) {
        return false
    }

    const referencedName = getReferencedMixinName(propertyTypes[0])
    if (!referencedName) {
        return false
    }

    seen.add(base)
    const isCompatible = isModelCompatibleBase(referencedName, ctx, seen)
    seen.delete(base)
    return isCompatible
}

function isConcreteGroupBase (group: Group): boolean {
    if (group.Properties.some((property) => Array.isArray(property))) {
        return false
    }

    const properties = group.Properties as Property[]
    if (properties.length === 1) {
        const propType = Array.isArray(properties[0].Type) ? properties[0].Type : [properties[0].Type]
        if (isSinglePropertyMapKey(properties[0], propType.length)) {
            return false
        }
    }

    return true
}
