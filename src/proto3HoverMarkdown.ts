import type { ProtoTypeDeclaration, ProtoTypeIdentity } from './proto3TypeIndex';

export const OPEN_TYPE_DEFINITION = 'proto3.openTypeDefinition';
export const FIND_TYPE_REFERENCES = 'proto3.findTypeReferences';
export const HOVER_COMMANDS = [OPEN_TYPE_DEFINITION, FIND_TYPE_REFERENCES];

export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}\[\]()<>#+.!|~-]/g, '\\$&');
}

function typeLink(label: string, command: string, type: ProtoTypeIdentity): string {
  // Keep source positions out of links: edits can move a declaration before a click.
  const identity: ProtoTypeIdentity = { uri: type.uri, fullName: type.fullName };
  const args = encodeURIComponent(JSON.stringify([identity])).replace(
    /[!'()*]/g,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `[${label}](command:${command}?${args})`;
}

function count(value: number, singular: string): string {
  return `${value} ${singular}${value === 1 ? '' : 's'}`;
}

function inlineComment(comment?: string): string {
  return comment ? ` *// ${escapeMarkdown(comment.trim().replace(/\s+/g, ' '))}*` : '';
}

export function renderTypeHover(type: ProtoTypeDeclaration): string {
  let result = `**${type.kind} ${escapeMarkdown(type.fullName)}**\n\n`;
  if (type.comment) result += `${escapeMarkdown(type.comment)}\n\n`;

  if (type.kind === 'message') {
    if (type.fields.length) {
      result += '**Fields:**\n\n';
      for (const field of type.fields) {
        const label = field.label ? `${field.label} ` : '';
        result += `- \`${field.name}: ${label}${field.type}\` = ${field.number};${inlineComment(field.comment)}\n`;
      }
    }

    const messages = type.nestedTypes.filter(nested => nested.kind === 'message');
    const enums = type.nestedTypes.filter(nested => nested.kind === 'enum');
    if (messages.length) {
      result += '\n**Nested Messages:**\n\n';
      for (const nested of messages) {
        const summary = [count(nested.fields.length, 'field')];
        const childMessages = nested.nestedTypes.filter(child => child.kind === 'message').length;
        const childEnums = nested.nestedTypes.filter(child => child.kind === 'enum').length;
        if (childMessages) summary.push(count(childMessages, 'nested message'));
        if (childEnums) summary.push(count(childEnums, 'nested enum'));
        result += `- ${typeLink(`\`${nested.name}\``, OPEN_TYPE_DEFINITION, nested)} — ${summary.join(', ')}${inlineComment(nested.comment)}\n`;
      }
    }
    if (enums.length) {
      result += '\n**Nested Enums:**\n\n';
      for (const nested of enums) {
        result += `- ${typeLink(`\`${nested.name}\``, OPEN_TYPE_DEFINITION, nested)} — ${count(nested.values.length, 'value')}${inlineComment(nested.comment)}\n`;
      }
    }
    result += `\n${typeLink('Find References', FIND_TYPE_REFERENCES, type)}\n`;
  } else if (type.values.length) {
    result += '**Values:**\n\n';
    for (const value of type.values) {
      result += `- \`${value.name}\` = ${value.number};${inlineComment(value.comment)}\n`;
    }
  }
  return result;
}
