import { z } from "zod";

/** Materialized Jira REST v3 read components from swagger-v3.v3.json?_v=1.8516.149.
 * Upstream SHA-256: 5dc3ab3fb5735724ff4d815f2c8d776910dab5d7d6f97e11c224ddb0bf35aa72
 * Schema annotations/defaults omitted; additive output fields remain allowed.
 * Jira timestamps stay native strings (including +0000); no RFC3339 coercion.
 * Changelog unset from/to values allow native null.
 * Only the named read roots and their referenced provider component types are included.
 */
const definitions = {
  "ApplicationRole": {
    "additionalProperties": true,
    "properties": {
      "defaultGroups": {
        "items": {
          "type": "string"
        },
        "type": "array",
        "uniqueItems": true
      },
      "defaultGroupsDetails": {
        "items": {
          "$ref": "#/$defs/GroupName"
        },
        "type": "array"
      },
      "defined": {
        "type": "boolean"
      },
      "groupDetails": {
        "items": {
          "$ref": "#/$defs/GroupName"
        },
        "type": "array"
      },
      "groups": {
        "items": {
          "type": "string"
        },
        "type": "array",
        "uniqueItems": true
      },
      "hasUnlimitedSeats": {
        "type": "boolean"
      },
      "key": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "numberOfSeats": {
        "format": "int32",
        "type": "integer"
      },
      "platform": {
        "type": "boolean"
      },
      "remainingSeats": {
        "format": "int32",
        "type": "integer"
      },
      "selectedByDefault": {
        "type": "boolean"
      },
      "userCount": {
        "format": "int32",
        "type": "integer"
      },
      "userCountDescription": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "AvatarUrlsBean": {
    "additionalProperties": true,
    "properties": {
      "16x16": {
        "format": "uri",
        "type": "string"
      },
      "24x24": {
        "format": "uri",
        "type": "string"
      },
      "32x32": {
        "format": "uri",
        "type": "string"
      },
      "48x48": {
        "format": "uri",
        "type": "string"
      }
    },
    "type": "object"
  },
  "ChangeDetails": {
    "additionalProperties": true,
    "properties": {
      "field": {
        "type": "string"
      },
      "fieldId": {
        "type": "string"
      },
      "fieldtype": {
        "type": "string"
      },
      "from": {
        "type": [
          "string",
          "null"
        ]
      },
      "fromString": {
        "type": [
          "string",
          "null"
        ]
      },
      "to": {
        "type": [
          "string",
          "null"
        ]
      },
      "toString": {
        "type": [
          "string",
          "null"
        ]
      }
    },
    "type": "object"
  },
  "Changelog": {
    "additionalProperties": true,
    "properties": {
      "author": {
        "allOf": [
          {
            "$ref": "#/$defs/UserDetails"
          }
        ]
      },
      "created": {
        "type": "string"
      },
      "historyMetadata": {
        "allOf": [
          {
            "$ref": "#/$defs/HistoryMetadata"
          }
        ]
      },
      "id": {
        "type": "string"
      },
      "items": {
        "items": {
          "$ref": "#/$defs/ChangeDetails"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "Comment": {
    "additionalProperties": true,
    "properties": {
      "author": {
        "allOf": [
          {
            "$ref": "#/$defs/UserDetails"
          }
        ]
      },
      "body": {},
      "created": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "jsdAuthorCanSeeRequest": {
        "type": "boolean"
      },
      "jsdPublic": {
        "type": "boolean"
      },
      "properties": {
        "items": {
          "$ref": "#/$defs/EntityProperty"
        },
        "type": "array"
      },
      "renderedBody": {
        "type": "string"
      },
      "self": {
        "type": "string"
      },
      "updateAuthor": {
        "allOf": [
          {
            "$ref": "#/$defs/UserDetails"
          }
        ]
      },
      "updated": {
        "type": "string"
      },
      "visibility": {
        "allOf": [
          {
            "$ref": "#/$defs/Visibility"
          }
        ]
      }
    },
    "type": "object"
  },
  "EntityProperty": {
    "additionalProperties": true,
    "properties": {
      "key": {
        "type": "string"
      },
      "value": {}
    },
    "type": "object"
  },
  "FieldCreateMetadata": {
    "additionalProperties": true,
    "properties": {
      "allowedValues": {
        "items": {},
        "type": "array"
      },
      "autoCompleteUrl": {
        "type": "string"
      },
      "configuration": {
        "additionalProperties": {},
        "type": "object"
      },
      "defaultValue": {},
      "fieldId": {
        "type": "string"
      },
      "hasDefaultValue": {
        "type": "boolean"
      },
      "key": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "operations": {
        "items": {
          "type": "string"
        },
        "type": "array"
      },
      "required": {
        "type": "boolean"
      },
      "schema": {
        "allOf": [
          {
            "$ref": "#/$defs/JsonTypeBean"
          }
        ]
      }
    },
    "required": [
      "fieldId",
      "key",
      "name",
      "operations",
      "required",
      "schema"
    ],
    "type": "object"
  },
  "FieldMetadata": {
    "additionalProperties": true,
    "properties": {
      "allowedValues": {
        "items": {},
        "type": "array"
      },
      "autoCompleteUrl": {
        "type": "string"
      },
      "configuration": {
        "additionalProperties": {},
        "type": "object"
      },
      "defaultValue": {},
      "hasDefaultValue": {
        "type": "boolean"
      },
      "key": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "operations": {
        "items": {
          "type": "string"
        },
        "type": "array"
      },
      "required": {
        "type": "boolean"
      },
      "schema": {
        "allOf": [
          {
            "$ref": "#/$defs/JsonTypeBean"
          }
        ]
      }
    },
    "required": [
      "key",
      "name",
      "operations",
      "required",
      "schema"
    ],
    "type": "object"
  },
  "GroupName": {
    "additionalProperties": true,
    "properties": {
      "groupId": {
        "nullable": true,
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "self": {
        "format": "uri",
        "type": "string"
      }
    },
    "type": "object"
  },
  "Hierarchy": {
    "additionalProperties": true,
    "properties": {
      "baseLevelId": {
        "format": "int64",
        "type": "integer"
      },
      "levels": {
        "items": {
          "$ref": "#/$defs/SimplifiedHierarchyLevel"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "HistoryMetadata": {
    "additionalProperties": true,
    "properties": {
      "activityDescription": {
        "type": "string"
      },
      "activityDescriptionKey": {
        "type": "string"
      },
      "actor": {
        "allOf": [
          {
            "$ref": "#/$defs/HistoryMetadataParticipant"
          }
        ]
      },
      "cause": {
        "allOf": [
          {
            "$ref": "#/$defs/HistoryMetadataParticipant"
          }
        ]
      },
      "description": {
        "type": "string"
      },
      "descriptionKey": {
        "type": "string"
      },
      "emailDescription": {
        "type": "string"
      },
      "emailDescriptionKey": {
        "type": "string"
      },
      "extraData": {
        "additionalProperties": {
          "type": "string"
        },
        "type": "object"
      },
      "generator": {
        "allOf": [
          {
            "$ref": "#/$defs/HistoryMetadataParticipant"
          }
        ]
      },
      "type": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "HistoryMetadataParticipant": {
    "additionalProperties": true,
    "properties": {
      "avatarUrl": {
        "type": "string"
      },
      "displayName": {
        "type": "string"
      },
      "displayNameKey": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "type": {
        "type": "string"
      },
      "url": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "IncludedFields": {
    "additionalProperties": true,
    "properties": {
      "actuallyIncluded": {
        "items": {
          "type": "string"
        },
        "type": "array",
        "uniqueItems": true
      },
      "excluded": {
        "items": {
          "type": "string"
        },
        "type": "array",
        "uniqueItems": true
      },
      "included": {
        "items": {
          "type": "string"
        },
        "type": "array",
        "uniqueItems": true
      }
    },
    "type": "object"
  },
  "IssueBean": {
    "additionalProperties": true,
    "properties": {
      "changelog": {
        "allOf": [
          {
            "$ref": "#/$defs/PageOfChangelogs"
          }
        ]
      },
      "editmeta": {
        "allOf": [
          {
            "$ref": "#/$defs/IssueUpdateMetadata"
          }
        ]
      },
      "expand": {
        "type": "string"
      },
      "fields": {
        "additionalProperties": {},
        "type": "object"
      },
      "fieldsToInclude": {
        "$ref": "#/$defs/IncludedFields"
      },
      "id": {
        "type": "string"
      },
      "key": {
        "type": "string"
      },
      "names": {
        "additionalProperties": {
          "type": "string"
        },
        "type": "object"
      },
      "operations": {
        "allOf": [
          {
            "$ref": "#/$defs/Operations"
          }
        ]
      },
      "properties": {
        "additionalProperties": {},
        "type": "object"
      },
      "renderedFields": {
        "additionalProperties": {},
        "type": "object"
      },
      "schema": {
        "additionalProperties": {
          "$ref": "#/$defs/JsonTypeBean"
        },
        "type": "object"
      },
      "self": {
        "format": "uri",
        "type": "string"
      },
      "transitions": {
        "items": {
          "$ref": "#/$defs/IssueTransition"
        },
        "type": "array"
      },
      "versionedRepresentations": {
        "additionalProperties": {
          "additionalProperties": {},
          "type": "object"
        },
        "type": "object"
      }
    },
    "type": "object"
  },
  "IssueTransition": {
    "additionalProperties": true,
    "properties": {
      "expand": {
        "type": "string"
      },
      "fields": {
        "additionalProperties": {
          "$ref": "#/$defs/FieldMetadata"
        },
        "type": "object"
      },
      "hasScreen": {
        "type": "boolean"
      },
      "id": {
        "type": "string"
      },
      "isAvailable": {
        "type": "boolean"
      },
      "isConditional": {
        "type": "boolean"
      },
      "isGlobal": {
        "type": "boolean"
      },
      "isInitial": {
        "type": "boolean"
      },
      "looped": {
        "type": "boolean"
      },
      "name": {
        "type": "string"
      },
      "to": {
        "allOf": [
          {
            "$ref": "#/$defs/StatusDetails"
          }
        ]
      }
    },
    "type": "object"
  },
  "IssueTypeDetails": {
    "additionalProperties": true,
    "properties": {
      "avatarId": {
        "format": "int64",
        "type": "integer"
      },
      "description": {
        "type": "string"
      },
      "entityId": {
        "format": "uuid",
        "type": "string"
      },
      "hierarchyLevel": {
        "format": "int32",
        "type": "integer"
      },
      "iconUrl": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "scope": {
        "allOf": [
          {
            "$ref": "#/$defs/Scope"
          }
        ]
      },
      "self": {
        "type": "string"
      },
      "subtask": {
        "type": "boolean"
      }
    },
    "type": "object"
  },
  "IssueTypeIssueCreateMetadata": {
    "additionalProperties": true,
    "properties": {
      "avatarId": {
        "format": "int64",
        "type": "integer"
      },
      "description": {
        "type": "string"
      },
      "entityId": {
        "format": "uuid",
        "type": "string"
      },
      "expand": {
        "type": "string"
      },
      "fields": {
        "additionalProperties": {
          "$ref": "#/$defs/FieldMetadata"
        },
        "type": "object"
      },
      "hierarchyLevel": {
        "format": "int32",
        "type": "integer"
      },
      "iconUrl": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "scope": {
        "allOf": [
          {
            "$ref": "#/$defs/Scope"
          }
        ]
      },
      "self": {
        "type": "string"
      },
      "subtask": {
        "type": "boolean"
      }
    },
    "type": "object"
  },
  "IssueUpdateMetadata": {
    "properties": {
      "fields": {
        "additionalProperties": {
          "$ref": "#/$defs/FieldMetadata"
        },
        "type": "object"
      }
    },
    "type": "object"
  },
  "JsonTypeBean": {
    "additionalProperties": true,
    "properties": {
      "configuration": {
        "additionalProperties": {},
        "type": "object"
      },
      "custom": {
        "type": "string"
      },
      "customId": {
        "format": "int64",
        "type": "integer"
      },
      "items": {
        "type": "string"
      },
      "system": {
        "type": "string"
      },
      "type": {
        "type": "string"
      }
    },
    "required": [
      "type"
    ],
    "type": "object"
  },
  "LinkGroup": {
    "additionalProperties": true,
    "properties": {
      "groups": {
        "items": {
          "$ref": "#/$defs/LinkGroup"
        },
        "type": "array"
      },
      "header": {
        "$ref": "#/$defs/SimpleLink"
      },
      "id": {
        "type": "string"
      },
      "links": {
        "items": {
          "$ref": "#/$defs/SimpleLink"
        },
        "type": "array"
      },
      "styleClass": {
        "type": "string"
      },
      "weight": {
        "format": "int32",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "ListWrapperCallbackApplicationRole": {
    "additionalProperties": true,
    "type": "object"
  },
  "ListWrapperCallbackGroupName": {
    "additionalProperties": true,
    "type": "object"
  },
  "Operations": {
    "additionalProperties": true,
    "properties": {
      "linkGroups": {
        "items": {
          "$ref": "#/$defs/LinkGroup"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "PageBeanChangelog": {
    "additionalProperties": true,
    "properties": {
      "isLast": {
        "type": "boolean"
      },
      "maxResults": {
        "format": "int32",
        "type": "integer"
      },
      "nextPage": {
        "format": "uri",
        "type": "string"
      },
      "self": {
        "format": "uri",
        "type": "string"
      },
      "startAt": {
        "format": "int64",
        "type": "integer"
      },
      "total": {
        "format": "int64",
        "type": "integer"
      },
      "values": {
        "items": {
          "$ref": "#/$defs/Changelog"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "PageBeanProject": {
    "additionalProperties": true,
    "properties": {
      "isLast": {
        "type": "boolean"
      },
      "maxResults": {
        "format": "int32",
        "type": "integer"
      },
      "nextPage": {
        "format": "uri",
        "type": "string"
      },
      "self": {
        "format": "uri",
        "type": "string"
      },
      "startAt": {
        "format": "int64",
        "type": "integer"
      },
      "total": {
        "format": "int64",
        "type": "integer"
      },
      "values": {
        "items": {
          "$ref": "#/$defs/Project"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "PageOfChangelogs": {
    "additionalProperties": true,
    "properties": {
      "histories": {
        "items": {
          "$ref": "#/$defs/Changelog"
        },
        "type": "array"
      },
      "maxResults": {
        "format": "int32",
        "type": "integer"
      },
      "startAt": {
        "format": "int32",
        "type": "integer"
      },
      "total": {
        "format": "int32",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "PageOfComments": {
    "additionalProperties": true,
    "properties": {
      "comments": {
        "items": {
          "$ref": "#/$defs/Comment"
        },
        "type": "array"
      },
      "maxResults": {
        "format": "int32",
        "type": "integer"
      },
      "startAt": {
        "format": "int64",
        "type": "integer"
      },
      "total": {
        "format": "int64",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "PageOfCreateMetaIssueTypeWithField": {
    "additionalProperties": true,
    "properties": {
      "fields": {
        "items": {
          "$ref": "#/$defs/FieldCreateMetadata"
        },
        "type": "array"
      },
      "maxResults": {
        "format": "int32",
        "type": "integer"
      },
      "results": {
        "items": {
          "$ref": "#/$defs/FieldCreateMetadata"
        },
        "type": "array"
      },
      "startAt": {
        "format": "int64",
        "type": "integer"
      },
      "total": {
        "format": "int64",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "PageOfCreateMetaIssueTypes": {
    "additionalProperties": true,
    "properties": {
      "createMetaIssueType": {
        "items": {
          "$ref": "#/$defs/IssueTypeIssueCreateMetadata"
        },
        "type": "array"
      },
      "issueTypes": {
        "items": {
          "$ref": "#/$defs/IssueTypeIssueCreateMetadata"
        },
        "type": "array"
      },
      "maxResults": {
        "format": "int32",
        "type": "integer"
      },
      "startAt": {
        "format": "int64",
        "type": "integer"
      },
      "total": {
        "format": "int64",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "PageOfWorklogs": {
    "additionalProperties": true,
    "properties": {
      "maxResults": {
        "format": "int32",
        "type": "integer"
      },
      "startAt": {
        "format": "int32",
        "type": "integer"
      },
      "total": {
        "format": "int32",
        "type": "integer"
      },
      "worklogs": {
        "items": {
          "$ref": "#/$defs/Worklog"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "Project": {
    "additionalProperties": true,
    "properties": {
      "archived": {
        "type": "boolean"
      },
      "archivedBy": {
        "allOf": [
          {
            "$ref": "#/$defs/User"
          }
        ]
      },
      "archivedDate": {
        "type": "string"
      },
      "assigneeType": {
        "enum": [
          "PROJECT_LEAD",
          "UNASSIGNED"
        ],
        "type": "string"
      },
      "avatarUrls": {
        "allOf": [
          {
            "$ref": "#/$defs/AvatarUrlsBean"
          }
        ]
      },
      "components": {
        "items": {
          "$ref": "#/$defs/ProjectComponent"
        },
        "type": "array"
      },
      "deleted": {
        "type": "boolean"
      },
      "deletedBy": {
        "allOf": [
          {
            "$ref": "#/$defs/User"
          }
        ]
      },
      "deletedDate": {
        "type": "string"
      },
      "description": {
        "type": "string"
      },
      "email": {
        "type": "string"
      },
      "expand": {
        "type": "string"
      },
      "favourite": {
        "type": "boolean"
      },
      "id": {
        "type": "string"
      },
      "insight": {
        "allOf": [
          {
            "$ref": "#/$defs/ProjectInsight"
          }
        ]
      },
      "isPrivate": {
        "type": "boolean"
      },
      "issueTypeHierarchy": {
        "allOf": [
          {
            "$ref": "#/$defs/Hierarchy"
          }
        ]
      },
      "issueTypes": {
        "items": {
          "$ref": "#/$defs/IssueTypeDetails"
        },
        "type": "array"
      },
      "key": {
        "type": "string"
      },
      "landingPageInfo": {
        "allOf": [
          {
            "$ref": "#/$defs/ProjectLandingPageInfo"
          }
        ]
      },
      "lead": {
        "allOf": [
          {
            "$ref": "#/$defs/User"
          }
        ]
      },
      "name": {
        "type": "string"
      },
      "permissions": {
        "allOf": [
          {
            "$ref": "#/$defs/ProjectPermissions"
          }
        ]
      },
      "projectCategory": {
        "allOf": [
          {
            "$ref": "#/$defs/ProjectCategory"
          }
        ]
      },
      "projectTypeKey": {
        "enum": [
          "software",
          "service_desk",
          "business",
          "product_discovery"
        ],
        "type": "string"
      },
      "properties": {
        "additionalProperties": {},
        "type": "object"
      },
      "retentionTillDate": {
        "type": "string"
      },
      "roles": {
        "additionalProperties": {
          "format": "uri",
          "type": "string"
        },
        "type": "object"
      },
      "self": {
        "format": "uri",
        "type": "string"
      },
      "simplified": {
        "type": "boolean"
      },
      "style": {
        "enum": [
          "classic",
          "next-gen"
        ],
        "type": "string"
      },
      "url": {
        "type": "string"
      },
      "uuid": {
        "format": "uuid",
        "type": "string"
      },
      "versions": {
        "items": {
          "$ref": "#/$defs/Version"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "ProjectCategory": {
    "additionalProperties": true,
    "properties": {
      "description": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "self": {
        "format": "uri",
        "type": "string"
      }
    },
    "type": "object"
  },
  "ProjectComponent": {
    "additionalProperties": true,
    "properties": {
      "ari": {
        "type": "string"
      },
      "assignee": {
        "allOf": [
          {
            "$ref": "#/$defs/User"
          }
        ]
      },
      "assigneeType": {
        "enum": [
          "PROJECT_DEFAULT",
          "COMPONENT_LEAD",
          "PROJECT_LEAD",
          "UNASSIGNED"
        ],
        "type": "string"
      },
      "description": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "isAssigneeTypeValid": {
        "type": "boolean"
      },
      "lead": {
        "allOf": [
          {
            "$ref": "#/$defs/User"
          }
        ]
      },
      "leadAccountId": {
        "maxLength": 128,
        "type": "string"
      },
      "leadUserName": {
        "type": "string"
      },
      "metadata": {
        "additionalProperties": {
          "type": "string"
        },
        "type": "object"
      },
      "name": {
        "type": "string"
      },
      "project": {
        "type": "string"
      },
      "projectId": {
        "format": "int64",
        "type": "integer"
      },
      "realAssignee": {
        "allOf": [
          {
            "$ref": "#/$defs/User"
          }
        ]
      },
      "realAssigneeType": {
        "enum": [
          "PROJECT_DEFAULT",
          "COMPONENT_LEAD",
          "PROJECT_LEAD",
          "UNASSIGNED"
        ],
        "type": "string"
      },
      "self": {
        "format": "uri",
        "type": "string"
      }
    },
    "type": "object"
  },
  "ProjectDetails": {
    "additionalProperties": true,
    "properties": {
      "avatarUrls": {
        "allOf": [
          {
            "$ref": "#/$defs/AvatarUrlsBean"
          }
        ]
      },
      "id": {
        "type": "string"
      },
      "key": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "projectCategory": {
        "allOf": [
          {
            "$ref": "#/$defs/UpdatedProjectCategory"
          }
        ]
      },
      "projectTypeKey": {
        "enum": [
          "software",
          "service_desk",
          "business",
          "product_discovery"
        ],
        "type": "string"
      },
      "self": {
        "type": "string"
      },
      "simplified": {
        "type": "boolean"
      }
    },
    "type": "object"
  },
  "ProjectInsight": {
    "additionalProperties": true,
    "properties": {
      "lastIssueUpdateTime": {
        "type": "string"
      },
      "totalIssueCount": {
        "format": "int64",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "ProjectLandingPageInfo": {
    "additionalProperties": true,
    "properties": {
      "attributes": {
        "additionalProperties": {
          "type": "string"
        },
        "type": "object"
      },
      "boardId": {
        "format": "int64",
        "type": "integer"
      },
      "boardName": {
        "type": "string"
      },
      "projectKey": {
        "type": "string"
      },
      "projectType": {
        "type": "string"
      },
      "queueCategory": {
        "type": "string"
      },
      "queueId": {
        "format": "int64",
        "type": "integer"
      },
      "queueName": {
        "type": "string"
      },
      "simpleBoard": {
        "type": "boolean"
      },
      "simplified": {
        "type": "boolean"
      },
      "url": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "ProjectPermissions": {
    "additionalProperties": true,
    "properties": {
      "canEdit": {
        "type": "boolean"
      }
    },
    "type": "object"
  },
  "Scope": {
    "additionalProperties": true,
    "properties": {
      "project": {
        "allOf": [
          {
            "$ref": "#/$defs/ProjectDetails"
          }
        ]
      },
      "type": {
        "enum": [
          "PROJECT",
          "TEMPLATE"
        ],
        "type": "string"
      }
    },
    "type": "object"
  },
  "SearchAndReconcileResults": {
    "additionalProperties": true,
    "properties": {
      "isLast": {
        "type": "boolean"
      },
      "issues": {
        "items": {
          "$ref": "#/$defs/IssueBean"
        },
        "type": "array"
      },
      "names": {
        "additionalProperties": {
          "type": "string"
        },
        "type": "object"
      },
      "nextPageToken": {
        "type": "string"
      },
      "schema": {
        "additionalProperties": {
          "$ref": "#/$defs/JsonTypeBean"
        },
        "type": "object"
      },
      "warnings": {
        "items": {
          "$ref": "#/$defs/SearchWarning"
        },
        "type": "array"
      }
    },
    "type": "object"
  },
  "SearchWarning": {
    "additionalProperties": true,
    "properties": {
      "details": {
        "allOf": [
          {
            "$ref": "#/$defs/SearchWarningLimitDetails"
          }
        ]
      },
      "message": {
        "type": "string"
      },
      "type": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "SearchWarningLimitDetails": {
    "additionalProperties": true,
    "properties": {
      "actual": {
        "format": "int64",
        "type": "integer"
      },
      "arguments": {
        "type": "string"
      },
      "clause": {
        "type": "string"
      },
      "limit": {
        "format": "int64",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "SimpleLink": {
    "additionalProperties": true,
    "properties": {
      "href": {
        "type": "string"
      },
      "iconClass": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "label": {
        "type": "string"
      },
      "styleClass": {
        "type": "string"
      },
      "title": {
        "type": "string"
      },
      "weight": {
        "format": "int32",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "SimpleListWrapperApplicationRole": {
    "additionalProperties": true,
    "properties": {
      "callback": {
        "$ref": "#/$defs/ListWrapperCallbackApplicationRole"
      },
      "items": {
        "items": {
          "$ref": "#/$defs/ApplicationRole"
        },
        "type": "array"
      },
      "max-results": {
        "format": "int32",
        "type": "integer"
      },
      "pagingCallback": {
        "$ref": "#/$defs/ListWrapperCallbackApplicationRole"
      },
      "size": {
        "format": "int32",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "SimpleListWrapperGroupName": {
    "additionalProperties": true,
    "properties": {
      "callback": {
        "$ref": "#/$defs/ListWrapperCallbackGroupName"
      },
      "items": {
        "items": {
          "$ref": "#/$defs/GroupName"
        },
        "type": "array"
      },
      "max-results": {
        "format": "int32",
        "type": "integer"
      },
      "pagingCallback": {
        "$ref": "#/$defs/ListWrapperCallbackGroupName"
      },
      "size": {
        "format": "int32",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "SimplifiedHierarchyLevel": {
    "additionalProperties": true,
    "properties": {
      "aboveLevelId": {
        "format": "int64",
        "type": "integer"
      },
      "belowLevelId": {
        "format": "int64",
        "type": "integer"
      },
      "externalUuid": {
        "format": "uuid",
        "type": "string"
      },
      "hierarchyLevelNumber": {
        "format": "int32",
        "type": "integer"
      },
      "id": {
        "format": "int64",
        "type": "integer"
      },
      "issueTypeIds": {
        "items": {
          "format": "int64",
          "type": "integer"
        },
        "type": "array"
      },
      "level": {
        "format": "int32",
        "type": "integer"
      },
      "name": {
        "type": "string"
      },
      "projectConfigurationId": {
        "format": "int64",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "StatusCategory": {
    "additionalProperties": true,
    "properties": {
      "colorName": {
        "type": "string"
      },
      "id": {
        "format": "int64",
        "type": "integer"
      },
      "key": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "self": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "StatusDetails": {
    "additionalProperties": true,
    "properties": {
      "description": {
        "type": "string"
      },
      "iconUrl": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "scope": {
        "allOf": [
          {
            "$ref": "#/$defs/Scope"
          }
        ]
      },
      "self": {
        "type": "string"
      },
      "statusCategory": {
        "allOf": [
          {
            "$ref": "#/$defs/StatusCategory"
          }
        ]
      }
    },
    "type": "object"
  },
  "UpdatedProjectCategory": {
    "additionalProperties": true,
    "properties": {
      "description": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "self": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "User": {
    "additionalProperties": true,
    "properties": {
      "accountId": {
        "maxLength": 128,
        "type": "string"
      },
      "accountType": {
        "enum": [
          "atlassian",
          "app",
          "customer",
          "unknown"
        ],
        "type": "string"
      },
      "active": {
        "type": "boolean"
      },
      "appType": {
        "type": "string"
      },
      "applicationRoles": {
        "allOf": [
          {
            "$ref": "#/$defs/SimpleListWrapperApplicationRole"
          }
        ]
      },
      "avatarUrls": {
        "allOf": [
          {
            "$ref": "#/$defs/AvatarUrlsBean"
          }
        ]
      },
      "displayName": {
        "type": "string"
      },
      "emailAddress": {
        "type": "string"
      },
      "expand": {
        "type": "string"
      },
      "groups": {
        "allOf": [
          {
            "$ref": "#/$defs/SimpleListWrapperGroupName"
          }
        ]
      },
      "guest": {
        "type": "boolean"
      },
      "key": {
        "type": "string"
      },
      "locale": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "self": {
        "format": "uri",
        "type": "string"
      },
      "timeZone": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "UserDetails": {
    "additionalProperties": true,
    "properties": {
      "accountId": {
        "maxLength": 128,
        "type": "string"
      },
      "accountType": {
        "type": "string"
      },
      "active": {
        "type": "boolean"
      },
      "avatarUrls": {
        "allOf": [
          {
            "$ref": "#/$defs/AvatarUrlsBean"
          }
        ]
      },
      "displayName": {
        "type": "string"
      },
      "emailAddress": {
        "type": "string"
      },
      "key": {
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "self": {
        "type": "string"
      },
      "timeZone": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "Version": {
    "additionalProperties": true,
    "properties": {
      "approvers": {
        "items": {
          "$ref": "#/$defs/VersionApprover"
        },
        "type": "array"
      },
      "archived": {
        "type": "boolean"
      },
      "description": {
        "type": "string"
      },
      "driver": {
        "type": "string"
      },
      "expand": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "issuesStatusForFixVersion": {
        "allOf": [
          {
            "$ref": "#/$defs/VersionIssuesStatus"
          }
        ]
      },
      "moveUnfixedIssuesTo": {
        "format": "uri",
        "type": "string"
      },
      "name": {
        "type": "string"
      },
      "operations": {
        "items": {
          "$ref": "#/$defs/SimpleLink"
        },
        "type": "array"
      },
      "overdue": {
        "type": "boolean"
      },
      "project": {
        "type": "string"
      },
      "projectId": {
        "format": "int64",
        "type": "integer"
      },
      "releaseDate": {
        "format": "date",
        "type": "string"
      },
      "released": {
        "type": "boolean"
      },
      "self": {
        "format": "uri",
        "type": "string"
      },
      "startDate": {
        "format": "date",
        "type": "string"
      },
      "userReleaseDate": {
        "type": "string"
      },
      "userStartDate": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "VersionApprover": {
    "additionalProperties": true,
    "properties": {
      "accountId": {
        "type": "string"
      },
      "declineReason": {
        "type": "string"
      },
      "description": {
        "type": "string"
      },
      "status": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "VersionIssuesStatus": {
    "additionalProperties": true,
    "properties": {
      "done": {
        "format": "int64",
        "type": "integer"
      },
      "inProgress": {
        "format": "int64",
        "type": "integer"
      },
      "toDo": {
        "format": "int64",
        "type": "integer"
      },
      "unmapped": {
        "format": "int64",
        "type": "integer"
      }
    },
    "type": "object"
  },
  "Visibility": {
    "additionalProperties": true,
    "properties": {
      "identifier": {
        "nullable": true,
        "type": "string"
      },
      "type": {
        "enum": [
          "group",
          "role"
        ],
        "type": "string"
      },
      "value": {
        "type": "string"
      }
    },
    "type": "object"
  },
  "Worklog": {
    "additionalProperties": true,
    "properties": {
      "author": {
        "allOf": [
          {
            "$ref": "#/$defs/UserDetails"
          }
        ]
      },
      "comment": {},
      "created": {
        "type": "string"
      },
      "id": {
        "type": "string"
      },
      "issueId": {
        "type": "string"
      },
      "properties": {
        "items": {
          "$ref": "#/$defs/EntityProperty"
        },
        "type": "array"
      },
      "self": {
        "format": "uri",
        "type": "string"
      },
      "started": {
        "type": "string"
      },
      "timeSpent": {
        "type": "string"
      },
      "timeSpentSeconds": {
        "format": "int64",
        "type": "integer"
      },
      "updateAuthor": {
        "allOf": [
          {
            "$ref": "#/$defs/UserDetails"
          }
        ]
      },
      "updated": {
        "type": "string"
      },
      "visibility": {
        "allOf": [
          {
            "$ref": "#/$defs/Visibility"
          }
        ]
      }
    },
    "type": "object"
  }
} as const;

/** zod 4.6 enforces `uniqueItems` with an identity transform, which Source operation schemas refuse; zod 4.5 ignored the keyword. */
function withoutUniqueItems(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUniqueItems);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key, child]) => !(key === "uniqueItems" && typeof child === "boolean")).map(([key, child]) => [key, withoutUniqueItems(child)]));
}
const convertible = withoutUniqueItems(definitions);

export function jiraNativeReadSchema(name: "Project" | "SearchAndReconcileResults" | "IssueBean" | "PageBeanProject" | "PageBeanChangelog" | "PageOfComments" | "PageOfWorklogs" | "PageOfCreateMetaIssueTypes" | "PageOfCreateMetaIssueTypeWithField" | "IssueUpdateMetadata" | "IssueTransition" | "Comment") {
  // Zod accepts mutable JSON Schema types; this generated snapshot stays read-only.
  return z.fromJSONSchema({$ref: `#/$defs/${name}`, $defs: convertible} as unknown as Parameters<typeof z.fromJSONSchema>[0]);
}
