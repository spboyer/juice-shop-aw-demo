/*
 * Copyright (c) 2014-2026 Bjoern Kimminich & the OWASP Juice Shop contributors.
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path'
import { type Request, type Response, type NextFunction } from 'express'

export function serveLogFiles () {
  return ({ params }: Request, res: Response, next: NextFunction) => {
    const file = params.file
    const logsRoot = path.resolve('logs')
    const resolvedPath = path.resolve(logsRoot, file)
    const relativePath = path.relative(logsRoot, resolvedPath)

    if (!file.includes('/') && !file.includes('\\') && relativePath !== '' && !relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
      res.sendFile(resolvedPath)
    } else {
      res.status(403)
      next(new Error('File names cannot contain path separators or escape the logs directory!'))
    }
  }
}
