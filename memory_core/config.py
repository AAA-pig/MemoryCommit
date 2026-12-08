"""显式配置对象，取代旧模块级环境变量（阶段2仅承载存储相关项）。"""
from dataclasses import dataclass


@dataclass
class Config:
    durability: str = "NORMAL"      # SQLite synchronous 档位
    foreign_keys: bool = True       # 关系级联依赖外键
