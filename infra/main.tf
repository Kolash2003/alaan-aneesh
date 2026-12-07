terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.31"
    }
  }
}

provider "aws" {
  region = var.region
}

provider "kubernetes" {
  config_path    = "~/.kube/config"
  config_context = var.kube_context
}

variable "region" {
  type    = string
  default = "me-central-1"
}

variable "kube_context" {
  type    = string
  default = "alaan-prod"
}

variable "environment" {
  type    = string
  default = "prod"
}

variable "image_tag" {
  type    = string
  default = "2026.12.01-4f2c9e1"
}

locals {
  tags = {
    service     = "receipt-worker"
    team        = "expenses"
    environment = var.environment
  }
}

# --- queues -----------------------------------------------------------------

resource "aws_sqs_queue" "receipt_processing_dlq" {
  name                      = "receipt-processing-dlq"
  message_retention_seconds = 1209600
  tags                      = local.tags
}

resource "aws_sqs_queue" "receipt_processing" {
  name                       = "receipt-processing"
  visibility_timeout_seconds = 300
  message_retention_seconds  = 345600
  receive_wait_time_seconds  = 20

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.receipt_processing_dlq.arn
    maxReceiveCount     = 3
  })

  tags = local.tags
}

resource "aws_sqs_queue_redrive_allow_policy" "receipt_processing_dlq" {
  queue_url = aws_sqs_queue.receipt_processing_dlq.id

  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.receipt_processing.arn]
  })
}

# --- alerting -----------------------------------------------------------------

resource "aws_sns_topic" "receipt_alerts_slack" {
  name = "receipt-alerts-slack"
  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "receipt_processing_backlog" {
  alarm_name          = "receipt-processing-backlog"
  alarm_description   = "receipt-processing has a backlog"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 500
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.receipt_processing.name
  }

  alarm_actions = [aws_sns_topic.receipt_alerts_slack.arn]
  ok_actions    = [aws_sns_topic.receipt_alerts_slack.arn]
  tags          = local.tags
}

# --- worker -------------------------------------------------------------------

resource "kubernetes_deployment" "receipt_worker" {
  metadata {
    name      = "receipt-worker"
    namespace = "expenses"
    labels = {
      app = "receipt-worker"
    }
  }

  spec {
    replicas = 4

    selector {
      match_labels = {
        app = "receipt-worker"
      }
    }

    template {
      metadata {
        labels = {
          app = "receipt-worker"
        }
      }

      spec {
        service_account_name = "receipt-worker"

        container {
          name  = "receipt-worker"
          image = "123456789012.dkr.ecr.me-central-1.amazonaws.com/receipt-worker:${var.image_tag}"
          args  = ["node", "worker/main.js"]

          env {
            name  = "QUEUE_URL"
            value = aws_sqs_queue.receipt_processing.url
          }
          env {
            name  = "AWS_REGION"
            value = var.region
          }
          env {
            name  = "LOG_LEVEL"
            value = "INFO"
          }
          env {
            name  = "DEPLOYMENT_ENVIRONMENT"
            value = var.environment
          }

          resources {
            requests = {
              cpu    = "1"
              memory = "1Gi"
            }
            limits = {
              cpu    = "2"
              memory = "2Gi"
            }
          }
        }
      }
    }
  }
}
