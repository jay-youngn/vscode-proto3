'use strict';

import vscode = require('vscode');

export const PROTO3_MODE: vscode.DocumentFilter = {
  language: 'proto3',
  scheme: 'file',
};

export const PROTO3_SEMANTIC_MODE: vscode.DocumentSelector = [
  PROTO3_MODE,
  { language: 'proto3', scheme: 'untitled' },
];
