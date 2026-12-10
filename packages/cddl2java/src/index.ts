import fs from 'node:fs/promises'
import path from 'node:path'
import util from 'node:util'

import camelcase from 'camelcase'
import { Array as CDDLArray, assertNoGenerics, getRangeKeyRange, isLiteralWithValue, isRangeKeyProperty, parse as parseCDDL, isFloatRange, type PropertyReference, type Property, type Group, type Variable, type Assignment, type PropertyType } from 'cddl'

import { pascalCase, writeFile } from './utils.js'
import { CDDL_PARSE_ERROR_MESSAGE } from './constants.js'
import {
    emptyResultTemplate,
    contextValueTemplate,
    accessibilityValueTemplate,
    getEnumTemplate,
    capabilitiesTemplate,
    newResultTemplate,
} from './templates.js'

type Scope = string
type FileName = string
type MapKey = [Scope, FileName]

function parseCDDLFile (filePath: string) {
    let ast

    try {
        ast = parseCDDL(filePath)
    } catch (err) {
        /* c8 ignore next */ console.log(util.format(CDDL_PARSE_ERROR_MESSAGE, `Failed to parse ${filePath}: ${(err as Error).stack}`))
        /* c8 ignore next */ process.exit(0)
    }

    /**
     * CDDL ast transformation
     * Unfortunately the CDDL can not be always correctly transformed into TypeScript
     * Therefor we need to make some adjustments here:
     *
     * - remove CommandData and Extensible from Command group
     */
    const commandGroup = ast.findIndex((a: Assignment) => a.Name === 'Command')
    if (commandGroup !== -1) {
        (ast[commandGroup] as Group).Properties = [(ast[commandGroup] as Group).Properties[0]]
    }

    /**
     * have groups with method property extend from Command group
     */
    const commandGroups = ast.filter((a: Assignment) => (
        a.Type === 'group' &&
        a.Properties &&
        a.Properties[0] &&
        (a.Properties[0] as Property).Name === 'method'
    )) as Group[]

    for (const g of commandGroups) {
        g.Properties.push({
            HasCut: false,
            Occurrence: { n: 1, m: 1 },
            Name: '',
            Type: [{ Type: 'group', Value: 'Command', Unwrapped: false }],
            Comments: []
        })
    }

    return ast
}

const stringTypes = [
    'script.InternalId',
    'browser.ClientWindow',
    'browser.UserContext',
    'browsingContext.BrowsingContext',
    'browsingContext.Navigation',
    'network.Request',
    'script.Channel',
    'script.Handle',
    'script.InternalId',
    'script.PreloadScript',
    'script.Realm',
    'script.SharedId',
    'browser.ClientWindow',
    'browser.UserContext',
    'browsingContext.BrowsingContext',
    'browsingContext.Navigation',
    'network.Request',
    'script.Channel',
    'script.Handle',
    'script.InternalId',
    'script.PreloadScript',
    'script.Realm',
    'script.SharedId'
]

async function createModules (assignments: Assignment[]) {
    const javaFiles = new Map<MapKey, string>()
    for (const assignment of assignments) {
        /**
         * only create methods for groups that have a method property and therefor are commands that
         * receive a certain result
         */
        if (assignment.Type !== 'group' || assignment.Properties.length === 0 || (assignment.Properties[0] as Property).Name !== 'method') {
            continue
        }

        const responseType = assignments.find((a) => camelcase(a.Name) === `${camelcase(assignment.Name)}Result`)
        const methodId = (((assignment.Properties[0] as Property).Type as PropertyReference[])[0]).Value as string
        const paramName = (((assignment.Properties[1] as Property).Type as PropertyReference[])[0]).Value as string

        // Extract scope and command from assignment name
        const [scope, command] = assignment.Name.split('.')
        const moduleScope = (scope[0].toUpperCase() + scope.slice(1)) as string

        // Handle parameter class name - safely extract from paramName
        let paramClass: string
        const paramParts = paramName.split('.')
        if (paramParts.length > 1) {
            // Parameter has a scope prefix (e.g., 'session.Capabilities')
            paramClass = paramParts[1][0].toUpperCase() + paramParts[1].slice(1)
        } else {
            // Parameter doesn't have a scope prefix
            paramClass = paramName[0].toUpperCase() + paramName.slice(1)
        }

        // Properly format parameter type
        const paramType = `${paramClass}`

        // Handle return type - should be in same package
        const resultTypeJava = responseType
            ? resultName(responseType.Name)
            : 'EmptyResult'

        // Adjust result type to proper package reference if it's EmptyResult
        const resultTypeJavaEmbed = responseType
            ? resultTypeJava
            : 'org.openqa.selenium.bidirectional.EmptyResult'

        const specUrl = `https://w3c.github.io/webdriver-bidi/#command-${methodId.replace('.', '-')}`
        const description = `WebDriver Bidi command to send command method "${methodId}" with parameters.`
        const c = [
            '*',
            ` * ${description}`,
            ` * @url ${specUrl}`,
            ` * @param parameters \`${paramType}\` {@link ${specUrl} | command parameter}`,
            ` * @return Command object with result type for ${methodId}`,
            ' *'
        ]

        const mapKey: MapKey = [moduleScope, `${moduleScope}Module`]
        if (!javaFiles.has(mapKey)) {
            javaFiles.set(mapKey, `package org.openqa.selenium.bidirectional.${scope.toLowerCase()};

import java.util.Map;
import java.util.HashMap;
import org.openqa.selenium.bidi.Command;
import org.openqa.selenium.bidirectional.EmptyResult;

/**
 * Auto generated class for running WebDriver BiDi ${scope.toLowerCase()} commands in Java
 */
public class ${moduleScope}Module {
`)
        }

        let code = javaFiles.get(mapKey) as string

        code += `
    /*${c.join('\n    ')}/
    public Command<${resultTypeJavaEmbed}> ${command} (${paramType} parameters) {
        return new Command<>(
            "${methodId}",
            parameters.asMap(),
            ${resultTypeJavaEmbed}.class
        );
    }
}`
        javaFiles.set(mapKey, code)
    }

    return javaFiles
}

// Helper function to get correct class name for result types
function resultName(name: string): string {
    const [_scope, resultName] = name.split('.');
    return resultName[0].toUpperCase() + resultName.slice(1);
}

async function createPropertyClasses (assignments: Assignment[]) {
    const javaPropFiles = new Map<MapKey, string>()
    const allGroupEnums = assignments
        .filter((a) => (
            a.Type === 'variable' &&
            Array.isArray(a.PropertyType) &&
            a.PropertyType.every((p: PropertyType) => (p as PropertyReference).Type === 'group'))
        )
        .map((a) => {
            const prop = ((a as Variable).PropertyType as PropertyReference[])
            return {
                name: (a as Variable).Name,
                enums: prop.map((p) => p.Value as string)
            }
        })

    for (const assignment of assignments) {
        /**
         * only create methods for groups that have a method property and therefor are commands that
         * receive a certain result
         */
        if (!(assignment.Type !== 'group' || assignment.Properties.length === 0 || (assignment.Properties[0] as Property).Name !== 'method')) {
            continue
        }

        /**
         * some commands have no scope, e.g. "Command"
         */
        if (!assignment.Name.includes('.')) {
            continue
        }

        const scopeCamelCase = assignment.Name.split('.')[0][0].toUpperCase() + assignment.Name.split('.')[0].slice(1)
        if ('Properties' in assignment) {
            const prop = assignment.Name.split('.')[1]
            const propClassName = prop[0].toUpperCase() + prop.slice(1)
            const mapKey: MapKey = [scopeCamelCase, propClassName]

            const props = new Map<string, { type: string, isLiteral: boolean, mapKeyExpr: string, isNonStringKey: boolean }>()
            const pendingRangeTypes: string[] = []
            const { usedFieldNames, usedGetterNames } = collectReservedJavaNames(assignment.Properties)
            for (const property of assignment.Properties) {
                if (Array.isArray(property) || !property.Name) {
                    continue
                }

                let { type, isLiteral } = parseType(property.Type)

                // Override specific unknown types with known implementations
                let finalType = type;

                // Check for array of types
                // {
                //     "HasCut": true,
                //     "Occurrence": {
                //       "n": 0,
                //       "m": null
                //     },
                //     "Name": "cookies",
                //     "Type": [
                //       {
                //         "Type": "array",
                //         "Name": "",
                //         "Values": [
                //           {
                //             "HasCut": false,
                //             "Occurrence": {
                //               "n": 0,
                //               "m": null
                //             },
                //             "Name": "",
                //             "Type": [
                //               {
                //                 "Type": "group",
                //                 "Value": "network.SetCookieHeader",
                //                 "Unwrapped": false
                //               }
                //             ],
                //             "Comments": []
                //           }
                //         ],
                //         "Comments": []
                //       }
                //     ],
                //     "Comments": []
                //   }
                if (
                    Array.isArray(property.Type) &&
                    property.Type.length > 0 &&
                    property.Type[0] &&
                    (property.Type[0] as CDDLArray).Type === 'array'
                ) {
                    const prop = property.Type[0] as CDDLArray
                    if (prop.Values && prop.Values.length > 0 && prop.Values[0] && Array.isArray((prop.Values[0] as Property).Type)) {
                        const propType = (prop.Values[0] as Property).Type as PropertyReference[]
                        if (typeof propType[0].Value === 'string') {
                            finalType = `List<${parseType(propType[0]).type}>`
                        }
                    }
                }

                /**
                 * special cases for which we don't have proper type handling yet
                 */
                if (type === 'Unknown') {
                    // Apply special case overrides for common property names
                    if (property.Name === 'capabilities') {
                        finalType = 'Capabilities';
                    } else if (property.Name === 'value' &&
                              (assignment.Name.includes('Accessibility') || assignment.Name.includes('Element'))) {
                        finalType = 'AccessibilityValue';
                    } else if (property.Name === 'value' && assignment.Name.includes('Context')) {
                        finalType = 'ContextValue';
                    } else if (property.Name === 'attributes') {
                        finalType = 'Map<String, String>';
                    } else {
                        /* c8 ignore next */ throw new Error(`Unknown property: ${property.Name}`)
                    }
                }

                if (isRangeKeyProperty(property)) {
                    const keyType = isFloatRange(getRangeKeyRange(property)) ? 'Double' : 'Long'
                    pendingRangeTypes.push(`Map<${keyType}, ${finalType}>`)
                    continue
                }
                const resolved = resolveJavaMemberProperty(property, usedFieldNames, usedGetterNames, assignment.Name)
                props.set(resolved.fieldName, { type: finalType, isLiteral, mapKeyExpr: resolved.mapKeyExpr, isNonStringKey: resolved.isNonStringKey })
            }

            const rangeProps: Array<[string, string]> = pendingRangeTypes.map((rangeMapType) => [
                allocateRangeFieldName(usedFieldNames, usedGetterNames),
                rangeMapType
            ])

            if (props.size > 0 || rangeProps.length > 0) {
                let code = ''
                if (!javaPropFiles.has(mapKey)) {
                    const implementsExtension = allGroupEnums.find(({ name, enums }) => name && enums.includes(`${scopeCamelCase.toLowerCase()}.${propClassName}`))
                    code += `package org.openqa.selenium.bidirectional.${scopeCamelCase.toLowerCase()};

import java.util.Map;
import java.util.HashMap;
import java.util.List;
import java.util.ArrayList;
import org.openqa.selenium.bidirectional.*;

/**
 * Auto-generated class for WebDriver BiDi protocol
 * Represents parameters for ${assignment.Name} command
 */
public class ${propClassName}${implementsExtension ? ` implements ${implementsExtension.name.includes('.') ? implementsExtension.name.split('.')[1] : implementsExtension.name}` : ''} {
`
                }

                const assignableProps: Array<[string, { type: string, isLiteral: boolean }]> = [
                    ...Array.from(props.entries()).filter(([_, { isLiteral }]) => !isLiteral),
                    ...rangeProps.map(([fieldName, mapType]): [string, { type: string, isLiteral: boolean }] => [fieldName, { type: mapType, isLiteral: false }])
                ]
                const literalProps = Array.from(props.entries()).filter(([_, { isLiteral }]: [string, { type: string, isLiteral: boolean }]) => isLiteral)

                // Add constructor
                const assignablePropsCode = assignableProps.length > 0
                    ? `
        ` + assignableProps.map(([prop]: [string, { type: string, isLiteral: boolean }]) => `this.${prop} = ${prop};`).join(`
        `)
                    : ''
                const literalPropsCode = literalProps.length > 0
                    ? `
        ` + literalProps.map(([prop, { type }]: [string, { type: string, isLiteral: boolean }]) => `this.${prop} = "${type}";`).join(`
        `)
                    : ''
                code += `
    /**
     * Creates a new ${propClassName} instance
     */
    public ${propClassName}(${assignableProps.map(([prop, { type }]: [string, { type: string, isLiteral: boolean }]) => `${type} ${prop}`).join(', ')}) {${
        assignablePropsCode + literalPropsCode}
    }
`
                // Add properties and getters
                const allFields: Array<[string, { type: string, isLiteral: boolean }]> = [
                    ...Array.from(props.entries()),
                    ...rangeProps.map(([fieldName, mapType]): [string, { type: string, isLiteral: boolean }] => [fieldName, { type: mapType, isLiteral: false }])
                ]
                for (const [prop, { type, isLiteral }] of allFields) {
                    const propName = parsePropertyName(prop)
                    const propNameCamelCase = propName[0].toUpperCase() + propName.slice(1)
                    // Use String type for literals
                    const javaType = isLiteral ? 'String' : type
                    code += `
    private final ${javaType} ${prop};

    /**
     * Gets the ${prop} property
     * @return ${javaType} value
     */
    public ${javaType} get${propNameCamelCase}() {
        return this.${prop};
    }
`
                }

                // Add asMap method for command parameters
                const hasNonStringKey = Array.from(props.values()).some(({ isNonStringKey }) => isNonStringKey)
                const mapKeyType = (rangeProps.length > 0 || hasNonStringKey) ? 'Object' : 'String'
                const mapStatements = [
                    ...Array.from(props.entries()).map(([prop, { mapKeyExpr }]) =>
                        `toReturn.put(${mapKeyExpr}, this.${prop});`
                    ),
                    ...rangeProps.map(([fieldName]) =>
                        `if (this.${fieldName} != null) {\n            toReturn.putAll(this.${fieldName});\n        }`
                    )
                ]
                code += `
    /**
     * Converts this object to a map for use with BiDi protocol
     * @return Map representation of this object
     */
    public Map<${mapKeyType}, Object> asMap() {
        Map<${mapKeyType}, Object> toReturn = new HashMap<>();
        ${mapStatements.join(`
        `)}
        return toReturn;
    }

}`
                javaPropFiles.set(mapKey, code)
            }
        } else if (assignment.Type === 'variable') {
            const propType = assignment.PropertyType as PropertyType[]

            /**
             * handle group enums like
             * {
             *   Type: 'variable',
             *   Name: 'input.WheelSourceAction',
             *   IsChoiceAddition: false,
             *   PropertyType: [
             *     { Type: 'group', Value: 'input.PauseAction', Unwrapped: false },
             *     { Type: 'group', Value: 'input.WheelScrollAction', Unwrapped: false }
             *   ],
             *   Comments: []
             * }
             */
            if (propType.every((p) => (p as PropertyReference).Type === 'group')) {
                const enumClasses = propType.map((p) => (p as PropertyReference).Value as string)
                const [module, prop] = assignment.Name.split('.')
                let code = (
                    '/**\n' +
                    ` * Auto-generated class for WebDriver BiDi protocol\n` +
                    ` * Represents enum for ${assignment.Name} which can be either of these classes:\n` +
                    ` *   - ${enumClasses.join('\n *   - ')}\n` +
                    ` */\n` +
                    `public class ${prop} {\n\n}`
                )
                javaPropFiles.set([pascalCase(module), prop], code)
            } else
            /**
             * handle literal enums like
             * {
             *   Type: 'variable',
             *   Name: 'input.PointerType',
             *   IsChoiceAddition: false,
             *   PropertyType: [
             *       { Type: 'literal', Value: 'mouse', Unwrapped: false },
             *       { Type: 'literal', Value: 'pen', Unwrapped: false },
             *       { Type: 'literal', Value: 'touch', Unwrapped: false }
             *   ],
             *   Comments: []
             * }
             */
            if (propType.every((p) => (p as PropertyReference).Type === 'literal' || (p as PropertyReference).Type === 'group')) {
                const [module, prop] = assignment.Name.split('.')
                const enumValues = propType.map((p) => {
                    if ((p as PropertyReference).Type === 'group') {
                        const [mod, prop] = ((p as PropertyReference).Value as string).split('.')
                        return `${mod.slice(0, 1).toUpperCase() + mod.slice(1)}.${prop}`
                    }
                    return (p as PropertyReference).Value
                }) as string[]
                const code = getEnumTemplate(prop, enumValues)
                javaPropFiles.set([pascalCase(module), prop], code)
            }
        }
    }

    return javaPropFiles
}

const JAVA_IDENTIFIER_RE = /^[\p{L}\p{Nl}\p{Sc}\p{Pc}][\p{L}\p{Nl}\p{Sc}\p{Pc}\p{Nd}\p{Mn}\p{Mc}\p{Cf}]*$/u

function toGetterSuffix (fieldName: string): string {
    const propName = parsePropertyName(fieldName)
    return propName[0].toUpperCase() + propName.slice(1)
}

function collectReservedJavaNames (properties: (Property | Property[])[]): {
    usedFieldNames: Set<string>
    usedGetterNames: Set<string>
} {
    const usedFieldNames = new Set<string>()
    const usedGetterNames = new Set<string>()
    for (const p of properties) {
        if (!Array.isArray(p) && Boolean(p.Name) && !isRangeKeyProperty(p) && !isLiteralWithValue(p.KeyType)) {
            const fName = parsePropertyName(p.Name)
            usedFieldNames.add(fName)
            usedGetterNames.add(toGetterSuffix(fName))
        }
    }
    return { usedFieldNames, usedGetterNames }
}

function allocateRangeFieldName (usedFieldNames: Set<string>, usedGetterNames: Set<string>): string {
    let candidate = 'entries'
    if (usedFieldNames.has(candidate) || usedGetterNames.has(toGetterSuffix(candidate))) {
        candidate = 'rangeEntries'
        let idx = 2
        while (usedFieldNames.has(candidate) || usedGetterNames.has(toGetterSuffix(candidate))) {
            candidate = `rangeEntries${idx++}`
        }
    }
    usedFieldNames.add(candidate)
    usedGetterNames.add(toGetterSuffix(candidate))
    return candidate
}

function resolveJavaMemberProperty (
    property: Property,
    usedFieldNames: Set<string>,
    usedGetterNames: Set<string>,
    assignmentName: string
): { fieldName: string, mapKeyExpr: string, isNonStringKey: boolean } {
    if (isLiteralWithValue(property.KeyType)) {
        if (property.KeyType.IsBytes) {
            throw new Error(`Unsupported byte-string key "${property.Name}" in "${assignmentName}": Java cannot safely use byte[] as a Map key`)
        }
        if (typeof property.KeyType.Value === 'number') {
            const val = property.KeyType.Value
            if (!Number.isFinite(val)) {
                throw new Error(`Unsupported non-finite numeric key "${property.Name}" in "${assignmentName}"`)
            }
            const isFloat = Boolean((property.KeyType as { IsFloat?: boolean }).IsFloat) || !Number.isInteger(val)
            if (!isFloat && !Number.isSafeInteger(val)) {
                throw new Error(`Unsupported out-of-range integer key "${property.Name}" in "${assignmentName}": exceeds JS safe integer precision`)
            }
            const isNegative = val < 0 || Object.is(val, -0)
            const absStr = String(Math.abs(val)).replace(/[^0-9A-Za-z]/g, '_')
            const baseName = isNegative ? `keyNeg${absStr}` : `key${absStr}`
            let candidate = baseName
            let idx = 2
            while (usedFieldNames.has(candidate) || usedGetterNames.has(toGetterSuffix(candidate))) {
                candidate = `${baseName}_${idx++}`
            }
            usedFieldNames.add(candidate)
            usedGetterNames.add(toGetterSuffix(candidate))
            const mapKeyExpr = isFloat
                ? (Object.is(val, -0) ? '-0.0d' : `${val}d`)
                : `${val}L`
            return { fieldName: candidate, mapKeyExpr, isNonStringKey: true }
        }
    }

    const fieldName = parsePropertyName(property.Name)
    if (!JAVA_IDENTIFIER_RE.test(fieldName)) {
        throw new Error(`Unsupported property key "${property.Name}" in "${assignmentName}": not a valid Java identifier`)
    }
    usedFieldNames.add(fieldName)
    usedGetterNames.add(toGetterSuffix(fieldName))
    return { fieldName, mapKeyExpr: JSON.stringify(property.Name), isNonStringKey: false }
}

function parsePropertyName (name: string): string {
    /**
     * avoid having assignments with reserved words
     */
    if (name === 'this') {
        return 'self'
    }
    if (name === 'self') {
        return 'this'
    }
    return name
}

export function parseType (specType: any): { type: string, isLiteral: boolean } {
    let type = 'Unknown'
    let isLiteral = false

    // Handle complex single object with Type field (not in an array)
    if (!Array.isArray(specType) && typeof specType === 'object' && 'Type' in specType) {
        specType = [specType]
    }

    // Handle single value types
    if (specType.length === 1) {
        // Handle primitive types
        if (specType[0] === 'bool') {
            return { type: 'Boolean', isLiteral: false };
        } else if (specType[0] === 'float') {
            return { type: 'Float', isLiteral: false };
        } else if ((specType[0] === 'string' || specType[0] === 'text')) {
            return { type: 'String', isLiteral: false };
        } else if (specType[0] === 'bstr' || specType[0] === 'bytes') {
            return { type: 'byte[]', isLiteral: false };
        } else if (specType[0] === 'null' || specType[0] === 'any') {
            return { type: 'Object', isLiteral: false };  // null/any represented as Object in Java
        } else if (typeof specType[0] === 'object') {
            // Handle various object types
            if ('Type' in specType[0]) {
                const objType = specType[0].Type

                if (objType === 'group') {
                    if ('Value' in specType[0] && typeof specType[0].Value === 'string') {
                        // Special types
                        const value = specType[0].Value;

                        // Numeric types
                        if (value === 'js-int') {
                            return { type: 'Integer', isLiteral: false };
                        } else if (value === 'js-uint') {
                            return { type: 'Long', isLiteral: false };
                        }

                        // Special case known types
                        const knownTypes: Record<string, string> = {
                            'session.Capabilities': 'Session.Capabilities',
                            'Capabilities': 'Capabilities',
                            'session.Subscription': 'String',
                            'browsingContext.BrowsingContext': 'String',
                            'browser.UserContext': 'String',
                            'browser.ClientWindow': 'String'
                        };

                        if (value in knownTypes) {
                            return { type: knownTypes[value], isLiteral: false };
                        }

                        if (stringTypes.includes(value)) {
                            return { type: 'String', isLiteral: false };
                        }

                        // Reference to another type - keep proper casing
                        const parts = value.split('.');
                        if (parts.length > 1) {
                            // Handle scoped types (e.g., 'session.Subscription')
                            const scope = parts[0][0].toUpperCase() + parts[0].slice(1);
                            const typeName = parts[1][0].toUpperCase() + parts[1].slice(1);
                            return { type: `${scope}.${typeName}`, isLiteral: false };
                        }
                        /* c8 ignore next */throw new Error(`Unknown type: ${value}`)
                    }
                } else if (objType === 'float') {
                    return { type: 'Float', isLiteral: false };
                } else if (objType === 'range') {
                    // For range types, determine integer vs float
                    if (specType[0].Value && typeof specType[0].Value === 'object' &&
                        specType[0].Value.Min && specType[0].Value.Min.Value !== undefined) {
                        return { type: isFloatRange(specType[0].Value) ? 'Float' : 'Integer', isLiteral: false };
                    }
                    /* c8 ignore next */ throw new Error(`Unknown type: ${JSON.stringify(specType[0].Value)}`)
                } else if (objType === 'literal' && 'Value' in specType[0] && specType[0].Value !== undefined) {
                    if (specType[0].IsBytes) {
                        return { type: 'byte[]', isLiteral: false };
                    }
                    return { type: specType[0].Value, isLiteral: true };
                } else if (Array.isArray(specType[0].Values)) {
                    const propType = specType[0].Values[0] as Property
                    if (propType.Type && Array.isArray(propType.Type) && propType.Type.length === 1) {
                        const subType = parseType(propType.Type[0])
                        return { type: `List<${subType.type}>`, isLiteral: false }
                    }

                    return { type: 'List<String>', isLiteral: false }
                }
            }

            // Handle type with operator (default values)
            if ('Operator' in specType[0] && specType[0].Operator) {
                // Handle boolean with default
                if (specType[0].Type === 'bool') {
                    return { type: 'Boolean', isLiteral: false };
                }

                // Handle complex types with operators
                if (typeof specType[0].Type === 'object' && 'Type' in specType[0].Type) {
                    if (specType[0].Type.Type === 'range') {
                        return { type: isFloatRange(specType[0].Type.Value) ? 'Float' : 'Integer', isLiteral: false };
                    } else if (specType[0].Type.Type === 'group' && 'Value' in specType[0].Type) {
                        if (specType[0].Type.Value === 'js-uint') {
                            return { type: 'Long', isLiteral: false };
                        }

                        // For other group references
                        const parts = specType[0].Type.Value.split('.');
                        if (parts.length > 1) {
                            const scope = parts[0][0].toUpperCase() + parts[0].slice(1);
                            const typeName = parts[1][0].toUpperCase() + parts[1].slice(1);
                            return { type: `${scope}.${typeName}`, isLiteral: false };
                        }
                    }
                }

                // Any other operator (.cbor, .cborseq, .size, .regexp, .bits, .and, .within,
                // .eq, .ne, .lt, .le, .gt, .ge, ...) is a validation constraint on the value,
                // not a structural type change - resolve the underlying type and ignore it,
                // the same way the other generators already treat these operators.
                if (typeof specType[0].Type === 'string') {
                    return parseType([specType[0].Type]);
                }

                if (Array.isArray(specType[0].Type) && specType[0].Type.length > 0) {
                    return parseType(specType[0].Type);
                }

                if (typeof specType[0].Type === 'object' && specType[0].Type !== null) {
                    return parseType([specType[0].Type]);
                }

            /* c8 ignore next */ throw new Error(`Unknown operator: ${JSON.stringify(specType[0].Operator)}`)
            }
        }
    } else {
        // Multiple types represent a union - use Object for unions
        return { type: 'Object', isLiteral: false };
    }

    return { type, isLiteral }
}

async function createJavaFiles (javaFiles: Map<MapKey, string>, outputDir: string) {
    for (const [[moduleScope, moduleName], code] of javaFiles.entries()) {
        const rootDir = path.join(outputDir, moduleScope)

        await fs.mkdir(rootDir, { recursive: true })
        await writeFile(path.resolve(rootDir, `${moduleName}.java`), code)
    }
}

async function createResultClasses (assignments: Assignment[]) {
    const javaResultFiles = new Map<MapKey, string>()
    for (const assignment of assignments) {
        /**
         * only create result classes for result types
         */
        if (!assignment.Name.includes('Result')) {
            continue
        }

        /**
         * skip empty result
         */
        if (assignment.Name === 'EmptyResult') {
            continue
        }

        /**
         * some results have no scope, skip them
         */
        if (!assignment.Name.includes('.')) {
            continue
        }

        const [scope, resultName] = assignment.Name.split('.')
        const scopeCamelCase = scope[0].toUpperCase() + scope.slice(1)
        const resultClassName = resultName[0].toUpperCase() + resultName.slice(1)
        const mapKey: MapKey = [scopeCamelCase, resultClassName]

        // Special case for session.NewResult - skip and handle separately
        if (assignment.Name === 'session.NewResult') {
            javaResultFiles.set(mapKey, newResultTemplate);
            continue;
        }

        const props = new Map<string, { type: string, isLiteral: boolean }>()

        if ('Properties' in assignment && assignment.Properties) {
            const pendingResultRangeTypes: string[] = []
            const { usedFieldNames: usedResultFields, usedGetterNames: usedResultGetters } = collectReservedJavaNames(assignment.Properties as Property[])
            for (const property of assignment.Properties as Property[]) {
                const { type, isLiteral } = parseType(property.Type)
                if (isRangeKeyProperty(property)) {
                    const keyType = isFloatRange(getRangeKeyRange(property)) ? 'Double' : 'Long'
                    pendingResultRangeTypes.push(`Map<${keyType}, ${type}>`)
                    continue
                }
                const resolved = resolveJavaMemberProperty(property, usedResultFields, usedResultGetters, assignment.Name)
                props.set(resolved.fieldName, { type, isLiteral })
            }
            for (const rangeMapType of pendingResultRangeTypes) {
                props.set(allocateRangeFieldName(usedResultFields, usedResultGetters), { type: rangeMapType, isLiteral: false })
            }
        }

        let code = `package org.openqa.selenium.bidirectional.${scopeCamelCase.toLowerCase()};

import java.util.Map;
import java.util.HashMap;
import java.util.List;
import java.util.ArrayList;
import org.openqa.selenium.bidirectional.EmptyResult;

/**
 * Auto-generated class for WebDriver BiDi protocol
 * Represents response for ${assignment.Name} command
 */
public class ${resultClassName} {
`

        if (props.size > 0) {
            // Add constructor
            code += `
    /**
     * Creates a new ${resultClassName} instance
     */
    public ${resultClassName}(${Array.from(props.entries()).map(([prop, { type }]: [string, { type: string, isLiteral: boolean }]) =>
        `${type} ${prop}`).join(', ')}) {
        ${Array.from(props.entries()).map(([prop]: [string, { type: string, isLiteral: boolean }]) =>
          `this.${prop} = ${prop};`).join(`
        `)}
    }

`
            // Add properties and getters
            for (const [prop, { type }] of props.entries()) {
                const propNameCamelCase = prop[0].toUpperCase() + prop.slice(1)
                code += `
    private final ${type} ${prop};

    /**
     * Gets the ${prop} property
     * @return ${type} value
     */
    public ${type} get${propNameCamelCase}() {
        return this.${prop};
    }
`
            }

        } else {
            // Empty constructor for classes without properties
            code += `
    /**
     * Creates a new ${resultClassName} instance
     */
    public ${resultClassName}() {
        // No properties to initialize
    }
`
        }

        javaResultFiles.set(mapKey, code)
    }

    return javaResultFiles
}

async function createEmptyResultClass(outputDir: string) {
    await fs.mkdir(path.join(outputDir), { recursive: true });
    await writeFile(path.resolve(outputDir, 'EmptyResult.java'), emptyResultTemplate);
}

async function createHelperClasses( outputDir: string) {
    // Create directories and write files
    await writeFile(path.resolve(outputDir, 'ContextValue.java'), contextValueTemplate);
    await writeFile(path.resolve(outputDir, 'AccessibilityValue.java'), accessibilityValueTemplate);
    await fs.mkdir(path.join(outputDir, 'Session'), { recursive: true });
    await writeFile(path.resolve(outputDir, 'Session/Capabilities.java'), capabilitiesTemplate);
}

export async function transform (cddlFilePath: string, outputDir: string) {
    const ast = parseCDDLFile(cddlFilePath)
    assertNoGenerics(ast, 'cddl2java')
    const [moduleCode, propertyCode, resultCode] = await Promise.all([
        createModules(ast),
        createPropertyClasses(ast),
        createResultClasses(ast)
    ])

    await fs.mkdir(outputDir, { recursive: true })
    await Promise.all([
        createJavaFiles(moduleCode, outputDir),
        createJavaFiles(propertyCode, outputDir),
        createJavaFiles(resultCode, outputDir),
        createEmptyResultClass(outputDir),
        createHelperClasses(outputDir)
    ])
}
