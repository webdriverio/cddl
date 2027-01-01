import { describe, expect, it } from 'vitest'

import type {
    Array as CDDLArray,
    Comment,
    Group,
    Operator,
    Property,
    PropertyReference,
    Tag,
    Variable
} from 'cddl'

import { transform } from '../src/index.js'

const COMMENTS: Comment[] = []

function comment (content: string, leading = false): Comment {
    return {
        Type: 'comment',
        Content: content,
        Leading: leading
    }
}

function groupRef (value: string, operator?: Operator): PropertyReference {
    return {
        Type: 'group',
        Value: value,
        Unwrapped: false,
        Operator: operator
    }
}

function rangeRef (): PropertyReference {
    return {
        Type: 'range',
        Value: {
            Min: 0,
            Max: 10,
            Inclusive: true
        },
        Unwrapped: false
    }
}

// whole-valued float bounds, shaped like the parser's actual literal nodes (IsFloat
// is what distinguishes `(0.0..1.0)` from `(0..1)` once both collapse to integers).
// Min/Max are declared as `number | string`, but the parser really emits literal
// nodes here - same gap the generators themselves work around with loose typing.
function floatRangeRef (): PropertyReference {
    return {
        Type: 'range',
        Value: {
            Min: { Type: 'literal', Value: 0, Unwrapped: false, IsFloat: true },
            Max: { Type: 'literal', Value: 1, Unwrapped: false, IsFloat: true },
            Inclusive: true
        } as any,
        Unwrapped: false
    }
}

function tagRef (typePart: string): PropertyReference {
    return {
        Type: 'tag',
        Value: {
            NumericPart: 1,
            TypePart: typePart
        } satisfies Tag,
        Unwrapped: false
    }
}

function literal (value: unknown): PropertyReference {
    return {
        Type: 'literal',
        Value: value as any,
        Unwrapped: false
    } as PropertyReference
}

function property (
    name: string,
    type: Property['Type'],
    overrides: Partial<Property> = {}
): Property {
    return {
        HasCut: false,
        Occurrence: { n: 1, m: 1 },
        Name: name,
        Type: type,
        Comments: COMMENTS,
        ...overrides
    }
}

function unnamedProperty (
    type: Property['Type'],
    overrides: Partial<Property> = {}
): Property {
    return property('', type, overrides)
}

function group (
    name: string,
    properties: Group['Properties'],
    comments: Comment[] = COMMENTS
): Group {
    return {
        Type: 'group',
        Name: name,
        IsChoiceAddition: false,
        Properties: properties,
        Comments: comments
    }
}

function array (
    name: string,
    values: CDDLArray['Values'],
    comments: Comment[] = COMMENTS
): CDDLArray {
    return {
        Type: 'array',
        Name: name,
        Values: values,
        Comments: comments
    }
}

function variable (
    name: string,
    propertyType: Variable['PropertyType'],
    comments: Comment[] = COMMENTS
): Variable {
    return {
        Type: 'variable',
        Name: name,
        PropertyType: propertyType,
        IsChoiceAddition: false,
        Comments: comments
    }
}

describe('transform edge cases', () => {
    it('should generate pydantic variants for union mixins with shared fields', () => {
        const output = transform([
            group('base', [property('kind', 'tstr')]),
            group('mixin-a', [property('a', 'int')]),
            group('mixin-b', [property('b', 'int')]),
            group('combined', [
                unnamedProperty(groupRef('base')),
                unnamedProperty([groupRef('mixin-a'), groupRef('mixin-b')]),
                property('enabled', 'bool', {
                    Occurrence: { n: 0, m: 1 },
                    Operator: { Type: 'default', Value: literal(true) },
                    Comments: [comment('inline docs')]
                })
            ], [comment('shared union mixin', true)])
        ], { pydantic: true })

        expect(output).toContain('# shared union mixin')
        expect(output).toContain('class _CombinedFields(BaseModel):')
        expect(output).toContain('enabled: Optional[bool] = Field(default=True)  # inline docs')
        expect(output).toContain('class _CombinedVariant0(_CombinedFields, MixinA, Base):')
        expect(output).toContain('class _CombinedVariant1(_CombinedFields, MixinB, Base):')
        expect(output).toContain('Combined = Union[_CombinedVariant0, _CombinedVariant1]')
    })

    it('should preserve template-like regexp strings in python-friendly types', () => {
        const typedDictOutput = transform([
            variable('channel', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('custom:.+')
                }
            } as any),
            variable('prefixed-name', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('foo_.+')
                }
            } as any),
            variable('sandwiched-name', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('some_.+_name')
                }
            } as any),
            variable('multi-slot-name', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('pre_.+_mid_.+_post')
                }
            } as any),
            group('event-envelope', [
                property('channel', {
                    Type: 'tstr',
                    Operator: {
                        Type: 'regexp',
                        Value: literal('custom:.+')
                    }
                } as any)
            ]),
            variable('email-address', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('[^@]+@[^@]+')
                }
            } as any)
        ])
        const pydanticOutput = transform([
            variable('channel', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('custom:.+')
                }
            } as any),
            variable('sandwiched-name', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('some_.+_name')
                }
            } as any),
            variable('email-address', {
                Type: 'tstr',
                Operator: {
                    Type: 'regexp',
                    Value: literal('[^@]+@[^@]+')
                }
            } as any)
        ], { pydantic: true })

        expect(typedDictOutput).toContain('from typing import Annotated')
        expect(typedDictOutput).toContain('Channel = Annotated[str, "custom:.+"]')
        expect(typedDictOutput).toContain('PrefixedName = Annotated[str, "foo_.+"]')
        expect(typedDictOutput).toContain('SandwichedName = Annotated[str, "some_.+_name"]')
        expect(typedDictOutput).toContain('MultiSlotName = Annotated[str, "pre_.+_mid_.+_post"]')
        expect(typedDictOutput).toContain('channel: Annotated[str, "custom:.+"]')
        expect(typedDictOutput).toContain('EmailAddress = Annotated[str, "[^@]+@[^@]+"]')
        expect(pydanticOutput).toContain('from pydantic import StringConstraints')
        expect(pydanticOutput).toContain('Channel = Annotated[str, StringConstraints(pattern="custom:.+")]')
        expect(pydanticOutput).toContain('SandwichedName = Annotated[str, StringConstraints(pattern="some_.+_name")]')
        expect(pydanticOutput).toContain('EmailAddress = Annotated[str, StringConstraints(pattern="[^@]+@[^@]+")]')
    })

    it('should collapse multiple union mixin groups into a single alias', () => {
        const output = transform([
            group('combined', [
                unnamedProperty(groupRef('base')),
                unnamedProperty([groupRef('mixin-a'), groupRef('mixin-b')]),
                unnamedProperty([groupRef('mixin-c'), groupRef('mixin-d')])
            ])
        ])

        expect(output).toContain('Combined = Union[Base, MixinA, MixinB, MixinC, MixinD]')
    })

    it('should handle empty arrays, choice arrays and nested arrays', () => {
        const output = transform([
            array('empty-list', [], [comment('empty array', true)]),
            array('choice-list', [[
                unnamedProperty('int'),
                unnamedProperty('tstr')
            ]]),
            array('nested-list', [
                unnamedProperty(array('', [
                    unnamedProperty(['int', 'tstr'])
                ]))
            ])
        ])

        expect(output).toContain('# empty array')
        expect(output).toContain('EmptyList = list[Any]')
        expect(output).toContain('ChoiceList = list[Union[int, str]]')
        expect(output).toContain('NestedList = list[Union[int, str]]')
    })

    it('should resolve inline groups, refs, tags and ranges into python types', () => {
        const output = transform([
            variable('tuple-type', group('', [
                unnamedProperty('int'),
                unnamedProperty('tstr')
            ]) as any),
            variable('choice-type', group('', [
                [unnamedProperty('int'), unnamedProperty('tstr')],
                unnamedProperty('bool')
            ]) as any),
            variable('dict-type', group('', [
                property('any', ['tstr'])
            ]) as any),
            variable('fallback-dict', group('', [
                property('foo', 'tstr')
            ]) as any),
            variable('group-array-type', {
                Type: 'group_array',
                Value: 'item-value',
                Unwrapped: false
            }),
            variable('mapped-tag-type', tagRef('tstr')),
            variable('custom-tag-type', tagRef('custom-tag')),
            variable('range-type', rangeRef()),
            variable('float-range-type', floatRangeRef()),
            variable('literal-null', literal(null)),
            variable('literal-null-string', literal('null'))
        ])

        expect(output).toContain('TupleType = Tuple[int, str]')
        expect(output).toContain('ChoiceType = Union[Tuple[int, str], bool]')
        expect(output).toContain('DictType = dict[Any, str]')
        expect(output).toContain('FallbackDict = dict[str, Any]')
        expect(output).toContain('GroupArrayType = list["ItemValue"]')
        expect(output).toContain('MappedTagType = str')
        expect(output).toContain('CustomTagType = "CustomTag"')
        expect(output).toContain('RangeType = int')
        // whole-valued float range `(0.0..1.0)` must stay `float`, not collapse to `int`
        expect(output).toContain('FloatRangeType = float')
        expect(output).toContain('LiteralNull = None')
        // a quoted "null" is a string literal, not None
        expect(output).toContain('LiteralNullString = Literal["null"]')
    })

    it('should reorder definitions so that dependencies precede their dependents', () => {
        const output = transform([
            variable('content-block', [
                groupRef('text-block'),
                groupRef('reasoning-block')
            ]),
            variable('annotation', [
                groupRef('citation'),
                groupRef('content-block')
            ]),
            group('text-block', [property('text', 'tstr')]),
            group('reasoning-block', [property('reasoning', 'tstr')]),
            group('citation', [property('url', 'tstr')])
        ])

        expect(output).toContain('ContentBlock = Union[TextBlock, ReasoningBlock]')
        expect(output).toContain('Annotation = Union[Citation, ContentBlock]')
        expect(output.indexOf('class TextBlock')).toBeLessThan(output.indexOf('ContentBlock = Union'))
        expect(output.indexOf('class ReasoningBlock')).toBeLessThan(output.indexOf('ContentBlock = Union'))
        expect(output.indexOf('class Citation')).toBeLessThan(output.indexOf('Annotation = Union'))
        expect(output.indexOf('ContentBlock = Union')).toBeLessThan(output.indexOf('Annotation = Union'))
    })

    it('should emit hard mixin dependencies before dependent classes', () => {
        const output = transform([
            group('base-record', [property('id', 'uint')]),
            variable('base-alias', {
                Type: 'group',
                Value: 'base-record',
                Unwrapped: false
            }),
            group('command-response', [
                unnamedProperty(groupRef('base-alias')),
                property('id', 'uint')
            ])
        ])

        expect(output.indexOf('class BaseRecord(TypedDict):')).toBeLessThan(output.indexOf('class CommandResponse(BaseRecord):'))
    })

    it('should render property defaults from both property and reference operators', () => {
        const output = transform([
            group('defaults', [
                property('count', 'int', {
                    Operator: { Type: 'default', Value: literal(7) }
                }),
                property('status', groupRef('status-value', {
                    Type: 'default',
                    Value: literal('ready')
                }), {
                    Comments: [comment('status docs')]
                }),
                property('maybe_enabled', 'bool', {
                    Occurrence: { n: 0, m: 1 },
                    Operator: { Type: 'default', Value: literal(false) }
                })
            ])
        ], { pydantic: true })

        expect(output).toContain('count: int = Field(default=7)')
        expect(output).toContain('status: StatusValue = Field(default="ready")  # status docs')
        expect(output).toContain('maybe_enabled: Optional[bool] = Field(default=False)')
    })

    it('should emit extensible TypedDict properties as extra_items', () => {
        const output = transform([
            variable('metadata-scalar', ['null', 'bool', 'int', 'float', 'text']),
            group('message-metadata', [
                property('provider', 'text', {
                    Occurrence: { n: 0, m: 1 }
                }),
                property('model', 'text', {
                    Occurrence: { n: 0, m: 1 }
                }),
                property('text', groupRef('metadata-scalar'), {
                    Occurrence: { n: 0, m: Infinity }
                })
            ])
        ])

        expect(output).toContain('class MessageMetadata(TypedDict, extra_items=MetadataScalar):')
        expect(output).toContain('provider: NotRequired[str]')
        expect(output).toContain('model: NotRequired[str]')
        expect(output).not.toContain('text: NotRequired[MetadataScalar]')
    })

    it('should emit typed extra fields for pydantic models', () => {
        const output = transform([
            variable('metadata-scalar', ['null', 'bool', 'int', 'float', 'text']),
            group('message-metadata', [
                property('provider', 'text', {
                    Occurrence: { n: 0, m: 1 }
                }),
                property('text', groupRef('metadata-scalar'), {
                    Occurrence: { n: 0, m: Infinity }
                })
            ])
        ], { pydantic: true })

        expect(output).toContain('from pydantic import BaseModel, ConfigDict, Field')
        expect(output).toContain('class MessageMetadata(BaseModel):')
        expect(output).toContain('__pydantic_extra__: dict[str, MetadataScalar] = Field(init=False)')
        expect(output).toContain(`model_config = ConfigDict(extra='allow')`)
        expect(output).not.toContain('text: MetadataScalar')
    })

    it('should cover direct type-resolution edge cases', () => {
        const output = transform([
            variable('direct-range', {
                Type: {
                    Type: 'range',
                    Value: {
                        Min: 0,
                        Max: 5,
                        Inclusive: true
                    },
                    Unwrapped: false
                }
            } as any),
            variable('direct-float-range', {
                Type: {
                    Type: 'range',
                    Value: {
                        Min: 0,
                        Max: 1.5,
                        Inclusive: true
                    },
                    Unwrapped: false
                }
            } as any),
            variable('mapped-any-wrapper', { Type: 'any' } as any),
            variable('operator-any-wrapper', {
                Type: { Type: 'any' },
                Operator: { Type: 'default', Value: literal(true) }
            } as any),
            variable('single-choice-inline', group('', [
                [unnamedProperty('int')]
            ]) as any),
            variable('empty-inline-array', array('', []) as any),
            variable('tag-any-type', tagRef('any')),
            group('dict-any', [property('any', 'tstr')]),
            group('unsupported-default', [
                property('status', groupRef('status-value', {
                    Type: 'default',
                    Value: groupRef('fallback-value')
                }))
            ])
        ], { pydantic: true })

        expect(output).toContain('DirectRange = int')
        // a non-whole-valued bound (1.5) is float even without the IsFloat marker
        expect(output).toContain('DirectFloatRange = float')
        expect(output).toContain('MappedAnyWrapper = Any')
        expect(output).toContain('OperatorAnyWrapper = Any')
        expect(output).toContain('SingleChoiceInline = int')
        expect(output).toContain('EmptyInlineArray = list[Any]')
        expect(output).toContain('TagAnyType = Any')
        expect(output).toContain('DictAny = dict[Any, str]')
        expect(output).toContain('status: StatusValue')
        expect(output).not.toContain('Field(default=fallback')
    })

    it('should cover array and group-choice single-branch paths', () => {
        const output = transform([
            group('named-choice-tail', [
                unnamedProperty(groupRef('left')),
                [unnamedProperty('bool')]
            ]),
            group('inline-union-head', [
                unnamedProperty(['int', 'tstr']),
                [unnamedProperty('bool')]
            ]),
            array('single-choice-array', [[unnamedProperty('int')]]),
            array('single-nested-array', [
                unnamedProperty(array('', [unnamedProperty('int')]))
            ]),
            array('multi-direct-array', [
                unnamedProperty(['int', 'tstr'])
            ])
        ])

        expect(output).toContain('NamedChoiceTail = Union[Left, bool]')
        expect(output).toContain('InlineUnionHead = Union[int, str, bool]')
        expect(output).toContain('SingleChoiceArray = list[int]')
        expect(output).toContain('SingleNestedArray = list[int]')
        expect(output).toContain('MultiDirectArray = list[Union[int, str]]')
    })

    it('should filter incompatible mixins while expanding supported aliases', () => {
        const output = transform([
            group('base', [property('id', 'uint')]),
            group('other-base', [property('name', 'tstr')]),
            group('extra-base', [property('kind', 'tstr')]),
            array('array-base', [unnamedProperty('int')]),
            group('choice-base', [[unnamedProperty('int'), unnamedProperty('tstr')]]),
            variable('union-alias', [groupRef('base'), groupRef('other-base')]),
            variable('native-alias', 'tstr'),
            group('with-operator-base', [
                unnamedProperty({
                    Type: groupRef('extra-base'),
                    Operator: { Type: 'default', Value: literal(true) }
                } as any),
                property('flag', 'bool')
            ]),
            group('expanded-union-alias', [
                unnamedProperty(groupRef('union-alias')),
                property('flag', 'bool')
            ]),
            group('filtered-mixins', [
                unnamedProperty(groupRef('native-alias')),
                unnamedProperty(groupRef('array-base')),
                unnamedProperty(groupRef('missing-base')),
                unnamedProperty(groupRef('choice-base')),
                property('flag', 'bool')
            ])
        ])

        expect(output).toContain('class WithOperatorBase(ExtraBase):')
        expect(output).toContain('class _ExpandedUnionAliasFields(TypedDict):')
        expect(output).toContain('class _ExpandedUnionAliasVariant0(_ExpandedUnionAliasFields, Base):')
        expect(output).toContain('class _ExpandedUnionAliasVariant1(_ExpandedUnionAliasFields, OtherBase):')
        expect(output).toContain('ExpandedUnionAlias = Union[_ExpandedUnionAliasVariant0, _ExpandedUnionAliasVariant1]')
        expect(output).toContain('class _FilteredMixinsFields(TypedDict):')
        expect(output).toContain('class _FilteredMixinsVariant0(_FilteredMixinsFields):')
        expect(output).toContain('class _FilteredMixinsVariant1(_FilteredMixinsFields):')
        expect(output).not.toContain('MissingBase')
        expect(output).not.toContain('class _FilteredMixinsVariant0(_FilteredMixinsFields, NativeAlias')
        expect(output).not.toContain('class _FilteredMixinsVariant0(_FilteredMixinsFields, ArrayBase')
    })

    it('should expand late-defined union aliases used as mixins', () => {
        const output = transform([
            group('base', [property('id', 'uint')]),
            group('other-base', [property('name', 'tstr')]),
            group('late-union-consumer', [
                unnamedProperty(groupRef('late-union-alias')),
                property('flag', 'bool')
            ]),
            variable('late-union-alias', [groupRef('base'), groupRef('other-base')])
        ])

        expect(output).toContain('class _LateUnionConsumerFields(TypedDict):')
        expect(output).toContain('class _LateUnionConsumerVariant0(_LateUnionConsumerFields, Base):')
        expect(output).toContain('class _LateUnionConsumerVariant1(_LateUnionConsumerFields, OtherBase):')
        expect(output).toContain('LateUnionConsumer = Union[_LateUnionConsumerVariant0, _LateUnionConsumerVariant1]')
    })

    it('should fall back safely for unknown assignment shapes', () => {
        const output = transform([
            { Type: 'mystery', Name: 'ghost' } as any
        ])

        expect(output).toContain('from __future__ import annotations')
    })

    it('should raise clear errors for unsupported transform inputs', () => {
        expect(() => transform([
            variable('unknown-native', 'nope')
        ])).toThrow('Unknown native type: "nope"')

        expect(() => transform([
            variable('unsupported-literal', literal({ foo: 'bar' }))
        ])).toThrow('Unsupported literal')

        expect(() => transform([
            variable('bad-group', { Type: 'group', Value: false, Unwrapped: false } as any)
        ])).toThrow('Unknown group type')

        expect(() => transform([
            variable('bad-reference', { Type: 'mystery', Value: 'oops', Unwrapped: false } as any)
        ])).toThrow('Unknown type')
    })

    it('should reorder variable aliases before their dependents', () => {
        const output = transform([
            variable('alias-a', groupRef('target-group')),
            group('target-group', [property('x', 'int')])
        ])

        expect(output.indexOf('class TargetGroup')).toBeLessThan(output.indexOf('AliasA = TargetGroup'))
        expect(output).toContain('AliasA = TargetGroup')
    })

    it('should reorder array element types before the array alias', () => {
        const output = transform([
            array('my-list', [unnamedProperty(groupRef('item'))]),
            group('item', [property('id', 'uint')])
        ])

        expect(output.indexOf('class Item')).toBeLessThan(output.indexOf('MyList = list[Item]'))
        expect(output).toContain('MyList = list[Item]')
    })

    it('should reorder extra_items type before the class using it', () => {
        const output = transform([
            group('metadata', [
                property('name', 'text', { Occurrence: { n: 0, m: 1 } }),
                property('text', groupRef('scalar'), {
                    Occurrence: { n: 0, m: Infinity }
                })
            ]),
            variable('scalar', ['null', 'bool', 'int'])
        ])

        expect(output.indexOf('Scalar = ')).toBeLessThan(output.indexOf('class Metadata'))
        expect(output).toContain('class Metadata(TypedDict, extra_items=Scalar):')
    })

    it('should still quote references to types that are not in the input', () => {
        const output = transform([
            variable('ref-external', groupRef('external-type')),
            array('list-external', [unnamedProperty(groupRef('missing'))])
        ])

        expect(output).toContain('RefExternal = "ExternalType"')
        expect(output).toContain('ListExternal = list["Missing"]')
    })

    it('should ignore malformed comment entries when rendering comments', () => {
        const output = transform([
            variable('commented', 'tstr', [
                comment('leading docs', true),
                null as any
            ])
        ])

        expect(output).toContain('# leading docs')
        expect(output).toContain('Commented = str')
    })

    it.each([
        ['cbor', 'inner'],       // .cbor's argument matches a single decoded item - a map is fine
        ['cborseq', 'innerList'] // .cborseq's argument matches the sequence taken as an array (RFC 8610 §3.8.4)
    ] as const)('should ignore the .%s operator and still map bstr to bytes', (operatorType, referencedType) => {
        // Either way this is a validation constraint on a byte string, not a structural
        // type change - same as every other operator (.size, .and, ...); the generator
        // never looks at what the reference resolves to.
        const output = transform([variable('payload', {
            Type: 'bstr',
            Operator: {
                Type: operatorType,
                Value: { Type: 'group', Value: referencedType, Unwrapped: false }
            }
        } as any)])
        expect(output).toContain('Payload = bytes')
    })

    it('should decode RFC 8610 byte string literals into Python bytes defaults', () => {
        const output = transform([
            group('byte-defaults', [
                property('hex-null', ['bstr', 'null'], {
                    Occurrence: { n: 0, m: 1 },
                    Operator: {
                        Type: 'default',
                        Value: { Type: 'literal', Value: "h'00'", IsBytes: true, Unwrapped: false }
                    }
                }),
                property('hex-spaced', 'bstr', {
                    Occurrence: { n: 0, m: 1 },
                    Operator: {
                        Type: 'default',
                        Value: { Type: 'literal', Value: "h'68 65 6c 6c 6f ff'", IsBytes: true, Unwrapped: false }
                    }
                }),
                property('b64-url', 'bstr', {
                    Occurrence: { n: 0, m: 1 },
                    Operator: {
                        Type: 'default',
                        Value: { Type: 'literal', Value: "b64'_-8'", IsBytes: true, Unwrapped: false }
                    }
                }),
                property('utf8-raw', 'bstr', {
                    Occurrence: { n: 0, m: 1 },
                    Operator: {
                        Type: 'default',
                        Value: { Type: 'literal', Value: "'hi\"\\\n'", IsBytes: true, Unwrapped: false }
                    }
                }),
                property('invalid-hex', 'bstr', {
                    Occurrence: { n: 0, m: 1 },
                    Operator: {
                        Type: 'default',
                        Value: { Type: 'literal', Value: "h'0'", IsBytes: true, Unwrapped: false }
                    }
                })
            ])
        ], { pydantic: true })

        expect(output).toContain('hex_null: Optional[Union[bytes, None]] = Field(default=b"\\x00")')
        expect(output).toContain('hex_spaced: Optional[bytes] = Field(default=b"hello\\xff")')
        expect(output).toContain('b64_url: Optional[bytes] = Field(default=b"\\xff\\xef")')
        expect(output).toContain('utf8_raw: Optional[bytes] = Field(default=b"hi\\"\\\\\\n")')
        expect(output).toContain('invalid_hex: Optional[bytes] = None')
        expect(output).not.toContain('Field(default="h\'')
    })

    it('should emit numeric dict for range keys and clearly reject generic rules', () => {
        const rangeKey = {
            Type: 'range',
            Value: {
                Min: { Type: 'literal', Value: 3, Unwrapped: false },
                Max: { Type: 'literal', Value: 255, Unwrapped: false },
                Inclusive: true
            },
            Unwrapped: false
        }
        const output = transform([
            group('ports', [
                property('3..255', ['int'], {
                    Occurrence: { n: 0, m: Infinity },
                    KeyType: rangeKey as any
                })
            ]),
            group('poly-ports', [
                property('3..255', ['int', 'tstr'], {
                    Occurrence: { n: 0, m: Infinity },
                    KeyType: rangeKey as any
                })
            ]),
            group('holder', [
                property('inline-map', {
                    Type: 'group',
                    Name: '',
                    IsChoiceAddition: false,
                    Properties: [
                        property('3..255', ['int', 'tstr'], {
                            Occurrence: { n: 0, m: Infinity },
                            KeyType: rangeKey as any
                        })
                    ],
                    Comments: []
                } as any)
            ])
        ])
        expect(output).toContain('Ports = dict[int, int]')
        expect(output).toContain('PolyPorts = dict[int, Union[int, str]]')
        expect(output).toContain('inline_map: dict[int, Union[int, str]]')
        expect(output).not.toContain('3..255')

        // Named field whose name collides with a native type (colon sets HasCut: true) must stay a class, not a dict
        const namedFieldAst = [
            group('message', [
                property('text', ['int', 'tstr'], { HasCut: true })
            ]),
            group('opt-message', [
                property('text', ['int', 'tstr'], { HasCut: true, Occurrence: { n: 0, m: 1 } })
            ])
        ]
        const typedDictOut = transform(namedFieldAst)
        expect(typedDictOut).toContain('class Message(TypedDict):')
        expect(typedDictOut).toContain('text: Union[int, str]')
        expect(typedDictOut).toContain('class OptMessage(TypedDict):')
        expect(typedDictOut).toContain('text: NotRequired[Union[int, str]]')
        expect(typedDictOut).not.toContain('Message = dict[')

        const pydanticOut = transform(namedFieldAst, { pydantic: true })
        expect(pydanticOut).toContain('class Message(BaseModel):')
        expect(pydanticOut).toContain('text: Union[int, str]')
        expect(pydanticOut).toContain('class OptMessage(BaseModel):')
        expect(pydanticOut).not.toContain('Message = dict[')

        // Explicit arrow map keys (HasCut: false or unbounded occurrence with cut arrow ^=>) still emit dicts
        const arrowMapOut = transform([
            group('str-map', [
                property('text', ['int', 'tstr'], { HasCut: false, Occurrence: { n: 0, m: Infinity } })
            ]),
            group('single-arrow-map', [
                property('text', ['int', 'tstr'], { HasCut: false, Occurrence: { n: 1, m: 1 } })
            ]),
            group('cut-arrow-map', [
                property('text', ['int', 'tstr'], { HasCut: true, Occurrence: { n: 0, m: Infinity } })
            ]),
            group('bounded-cut-arrow-map', [
                property('tstr', ['int', 'tstr'], { HasCut: true, KeyType: 'tstr' as any, Occurrence: { n: 1, m: 1 } })
            ])
        ])
        expect(arrowMapOut).toContain('StrMap = dict[str, Union[int, str]]')
        expect(arrowMapOut).toContain('SingleArrowMap = dict[str, Union[int, str]]')
        expect(arrowMapOut).toContain('CutArrowMap = dict[str, Union[int, str]]')
        expect(arrowMapOut).toContain('BoundedCutArrowMap = dict[str, Union[int, str]]')

        expect(() => transform([
            {
                ...array('pair', [unnamedProperty(groupRef('t'))]),
                GenericParameters: ['t']
            }
        ])).toThrow('Generic CDDL rules and references are not yet supported by cddl2py')
    })
})
