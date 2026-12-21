/*
 * Copyright (c) 2014-2026 Bjoern Kimminich & the OWASP Juice Shop contributors.
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path'
import { type Request, type Response, type NextFunction } from 'express'

export function serveKeyFiles () {
  return ({ params }: Request, res: Response, next: NextFunction) => {
    const file = params.file
    const keyRoot = path.resolve('encryptionkeys')

    if (typeof file !== 'string' || file.length === 0 || file.includes('/') || file.includes('\\') || file === '.' || file === '..') {
      res.status(403)
      next(new Error('Invalid key file name!'))
      return
    }

    const resolvedFile = path.resolve(keyRoot, file)
    const relativePath = path.relative(keyRoot, resolvedFile)
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      res.status(403)
      next(new Error('Access to file outside key directory is forbidden!'))
      return
    }

    res.sendFile(resolvedFile)
  }
}
