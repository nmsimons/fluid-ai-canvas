/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/**
 * The oldest Fluid client that may join a canvas, for creating and loading containers. Everything that opens a
 * canvas (the browser app and the canvas server) runs this repo's Fluid packages, so it matches their version.
 * Some features need a recent minimum: table column inserts and removes, for example, use transaction
 * constraints that require 2.80 or later and fail under an older setting.
 */
export const OLDEST_SUPPORTED_CLIENT = "3.15.0";
