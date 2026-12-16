import { createAwsQuickFixHooks } from "./src/provider.mjs";

export const AwsQuickFixPlugin = async (input = {}, options = {}) => createAwsQuickFixHooks(input, options);

export default AwsQuickFixPlugin;
