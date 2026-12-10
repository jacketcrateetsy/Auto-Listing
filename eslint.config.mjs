import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', '.server-vault/**/*', '.server-uploads/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
